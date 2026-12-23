package app.pixelpantry.tv.ui.home

import app.pixelpantry.tv.api.ApiClient
import app.pixelpantry.tv.api.Card
import app.pixelpantry.tv.api.CollectionSummary
import app.pixelpantry.tv.library.LibraryScanner
import app.pixelpantry.tv.ui.components.Toaster
import app.pixelpantry.tv.ui.components.key
import app.pixelpantry.tv.ui.home.HomeViewModel.NavEvent
import app.pixelpantry.tv.ui.home.HomeViewModel.UiState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.atomic.AtomicInteger

@OptIn(ExperimentalCoroutinesApi::class)
class HomeViewModelTest {
    private lateinit var server: MockWebServer
    private lateinit var api: ApiClient

    /** Requests in arrival order, as "METHOD /path". */
    private val requests = ConcurrentLinkedQueue<String>()
    private val homeLoads = AtomicInteger(0)
    private val statusPolls = AtomicInteger(0)

    /** Replies for successive GET /api/scan/status calls; the last one repeats. */
    private var scanStates = listOf("scanning", "idle")
    private var lastError: String? = null
    private var homeBody: () -> MockResponse = { json(homeFixture) }
    private var tvBody: String = tvFixture
    private var randomBody: () -> MockResponse = { json(randomItem) }
    private var withCollection = false
    private val genreMemory = GenreMemory()
    private var writeReply: () -> MockResponse = { json("""{"ok":true,"trashed":["a.mkv"]}""") }
    private val writeBodies = ConcurrentLinkedQueue<String>()

    private val strings = LibraryScanner.Strings(
        scanning = "Scanning…",
        updated = "Library updated",
        scanFailed = { "Scan failed: $it" },
    )

    @Before fun setUp() {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                requests += "${request.method} ${request.path}"
                writeBodies += request.body.readUtf8()
                return when (request.path) {
                    "/api/home" -> { homeLoads.incrementAndGet(); homeBody() }
                    "/api/shows/1/watched", "/api/items/20/watched" -> writeReply()
                    "/api/shows/1" -> if (request.method == "DELETE") writeReply() else json(showDetail)
                    "/api/movies/20" -> writeReply()
                    "/api/categories/tv?collections=1" -> json(tvBody)
                    "/api/categories/tv?genre=Sci-Fi%20%26%20Fantasy&collections=1" -> json(tvGenreFixture)
                    "/api/categories/tv?genre=Western&collections=1" -> json(tvBody)
                    "/api/categories/anime?collections=1" -> json(tvFixture)
                    "/api/categories/anime?genre=Animation&collections=1" -> json(animeOneGenreFixture)
                    "/api/categories/movies?collections=1" -> json(if (withCollection) moviesWithCollectionFixture else moviesFixture)
                    "/api/categories/movies/collections/119/watched" -> writeReply()
                    "/api/categories/movies?genre=Drama&collections=1" -> json(moviesFixture)
                    "/api/movies/random", "/api/movies/random?genre=Drama" -> randomBody()
                    "/api/scan" -> json("""{"status":${status("scanning")}}""").setResponseCode(202)
                    "/api/scan/status" -> {
                        val n = statusPolls.getAndIncrement()
                        json(status(scanStates[minOf(n, scanStates.lastIndex)]))
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        server.start()
        api = ApiClient(OkHttpClient(), ApiClient.defaultJson).also { it.baseUrl = server.url("/").toString().trimEnd('/') }
    }

    @After fun tearDown() {
        Dispatchers.resetMain()
        toastScope.cancel()
        runCatching { server.shutdown() }
    }

    private fun json(body: String) = MockResponse().setHeader("Content-Type", "application/json").setBody(body)

    private fun status(state: String) =
        """{"state":"$state","startedAt":1,"finishedAt":null,"filesSeen":3,"filesProcessed":1,"phase":"probe","lastError":${lastError?.let { "\"$it\"" } ?: "null"}}"""

    /** Toasts clear on a real-time scope (see ShowViewModelTest). */
    private val toastScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val toaster = Toaster(toastScope)

    /** Every toast shown, in order. */
    private val toasts = ConcurrentLinkedQueue<String>()

    private fun TestScope.scanner() =
        LibraryScanner(api, toaster, backgroundScope, strings, pollIntervalMs = 2_000)

    private val reconnects = AtomicInteger(0)
    private var onReconnect: () -> Unit = {}

    private fun TestScope.newVm(category: String = "home", scanner: LibraryScanner = scanner()): HomeViewModel {
        backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) { toaster.current.filterNotNull().collect { toasts += it } }
        return HomeViewModel(api, category, scanner, toaster, couldNotRefresh = "Could not refresh", movedToRecycleBin = "Moved to Recycle Bin", genreMemory = genreMemory, randomNone = "No films to pick from") {
            reconnects.incrementAndGet()
            onReconnect()
        }
    }

    /** Waits in real time (HTTP runs on real threads) until [condition] holds, failing after 5 s. */
    private suspend fun awaitRealTime(condition: () -> Boolean) = withContext(Dispatchers.Default) {
        withTimeout(5_000) { while (!condition()) delay(10) }
    }

    private suspend fun HomeViewModel.loaded(): UiState.Loaded = state.first { it !is UiState.Loading } as UiState.Loaded

    @Test fun homeLoadsNonEmptyRowsAndFocusesFirstCard() = runTest {
        val vm = newVm()
        val loaded = vm.loaded()
        assertEquals(listOf("continue", "recent"), loaded.rows.map { it.key })
        assertEquals(2, loaded.rows[1].cards.size)
        assertEquals(loaded.rows[0].cards[0], loaded.focused)
        assertEquals(listOf("GET /api/home"), requests.toList())
    }

    @Test fun categoryLoadsFromCategoryEndpoint() = runTest {
        val vm = newVm(category = "tv")
        val loaded = vm.loaded()
        assertEquals(listOf("recent", "all"), loaded.rows.map { it.key })
        assertEquals(listOf("GET /api/categories/tv?collections=1"), requests.toList())
    }

    @Test fun emptyLibraryIsLoadedWithNoRowsAndNoFocus() = runTest {
        homeBody = { json("""{"category":"home","rows":[{"key":"continue","title":"Continue watching","cards":[]},{"key":"recent","title":"Recently added","cards":[]}]}""") }
        val vm = newVm()
        assertEquals(UiState.Loaded(rows = emptyList(), focused = null), vm.loaded())
    }

    @Test fun errorCarriesServerMessage() = runTest {
        homeBody = { json("""{"error":"Database is locked"}""").setResponseCode(500) }
        val vm = newVm()
        assertEquals(UiState.Error("Database is locked"), vm.state.first { it !is UiState.Loading })
    }

    @Test fun onFocusUpdatesHeroCard() = runTest {
        val vm = newVm()
        val show = vm.loaded().rows[1].cards[0]
        vm.onFocus(show)
        assertEquals(show, (vm.state.value as UiState.Loaded).focused)
    }

    @Test fun openEmitsNavEventPerCardKind() = runTest {
        val vm = newVm()
        val rows = vm.loaded().rows
        val events = mutableListOf<NavEvent>()
        backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) { vm.navEvents.toList(events) }

        vm.open(rows[0].cards[0]) // continue-row episode
        vm.open(rows[1].cards[0]) // show
        vm.open(rows[1].cards[1]) // movie elsewhere

        assertEquals(listOf(NavEvent.Player(7), NavEvent.Show(1), NavEvent.Movie(20)), events)
    }

    @Test fun reloadsInPlaceWhenAScanFinishes() = runTest {
        val scanner = scanner()
        val vm = newVm(scanner = scanner)
        val focused = vm.loaded().rows[1].cards[0]
        vm.onFocus(focused)

        scanner.rescan()
        awaitRealTime { homeLoads.get() == 2 }

        assertEquals(1, requests.count { it == "POST /api/scan" })
        val reloaded = vm.state.value as UiState.Loaded
        assertEquals(focused, reloaded.focused) // refreshed in place, focus kept
    }

    @Test fun rescanDelegatesToTheSharedScanner() = runTest {
        val scanner = scanner()
        val home = newVm(scanner = scanner)
        val tv = newVm(category = "tv", scanner = scanner)
        home.loaded(); tv.loaded()

        home.rescan()
        tv.rescan()
        awaitRealTime { homeLoads.get() == 2 && requests.count { it == "GET /api/categories/tv?collections=1" } == 2 }

        assertEquals(1, requests.count { it == "POST /api/scan" })
    }

    @Test fun reloadsOnResumeButNotOnTheFirstResume() = runTest {
        val vm = newVm()
        vm.loaded()
        vm.onResume()
        assertEquals(1, homeLoads.get())

        vm.onResume()
        awaitRealTime { homeLoads.get() == 2 }
        assertTrue(vm.state.value is UiState.Loaded)
    }

    // Unreachable server and failed refreshes (Task 13)

    private val deadUrl = "http://127.0.0.1:1"

    @Test fun anUnreachableServerOnTheFirstLoadShowsUnreachableWithTheBaseUrl() = runTest {
        api.baseUrl = deadUrl
        val vm = newVm()
        assertEquals(UiState.Unreachable(deadUrl), vm.state.first { it !is UiState.Loading })
        assertEquals("the initial load does not resolve", 0, reconnects.get())
    }

    @Test fun aServerThatWantsPairingOnTheFirstLoadShowsUnreachableWithPairingRequired() = runTest {
        homeBody = { json("""{"error":"Pairing required"}""").setResponseCode(401) }
        val vm = newVm()
        assertEquals(UiState.Unreachable(api.baseUrl, pairingRequired = true), vm.state.first { it !is UiState.Loading })
    }

    @Test fun aFirstLoadWithoutAServerAddressResolvesFirst() = runTest {
        // Restored after process death before the connect screen ran (I6).
        val live = api.baseUrl
        api.baseUrl = ""
        onReconnect = { api.baseUrl = live }
        val vm = newVm()
        val loaded = vm.loaded()
        assertEquals(1, reconnects.get())
        assertEquals(listOf("continue", "recent"), loaded.rows.map { it.key })
    }

    @Test fun retryReconnectsOnceThenReloads() = runTest {
        val live = api.baseUrl
        api.baseUrl = deadUrl
        val vm = newVm()
        vm.state.first { it is UiState.Unreachable }
        onReconnect = { api.baseUrl = live }

        vm.retry()
        val loaded = vm.loaded()

        assertEquals(1, reconnects.get())
        assertEquals(listOf("continue", "recent"), loaded.rows.map { it.key })
    }

    @Test fun retryThatStillCannotReachShowsUnreachableAgain() = runTest {
        api.baseUrl = deadUrl
        val vm = newVm()
        vm.state.first { it is UiState.Unreachable }
        vm.retry()
        awaitRealTime { reconnects.get() == 1 && vm.state.value is UiState.Unreachable }
        assertEquals(UiState.Unreachable(deadUrl), vm.state.value)
    }

    @Test fun aFailedReloadKeepsTheLoadedPageAndToasts() = runTest {
        val vm = newVm()
        val before = vm.loaded()
        homeBody = { json("""{"error":"Database is locked"}""").setResponseCode(500) }
        vm.onResume()
        vm.onResume()
        awaitRealTime { "Could not refresh" in toasts }
        assertEquals(before, vm.state.value)
    }

    @Test fun anUnreachableReloadKeepsTheLoadedPageAndToasts() = runTest {
        val vm = newVm()
        val before = vm.loaded()
        api.baseUrl = deadUrl
        vm.onResume()
        vm.onResume()
        awaitRealTime { "Could not refresh" in toasts }
        assertEquals(before, vm.state.value)
    }

    @Test fun aScanToastsLibraryUpdatedOnceThePageReloaded() = runTest {
        val scanner = scanner()
        val vm = newVm(scanner = scanner)
        vm.loaded()
        scanner.rescan()
        awaitRealTime { "Library updated" in toasts }
        assertEquals(2, homeLoads.get())
        assertEquals(listOf("Scanning…", "Library updated"), toasts.toList())
    }

    @Test fun aResumeDuringTheScanReloadKeepsItsToast() = runTest {
        val scanner = scanner()
        val vm = newVm(scanner = scanner)
        vm.loaded()
        vm.onResume() // the first resume is the initial load
        homeBody = { json(homeFixture).setHeadersDelay(300, java.util.concurrent.TimeUnit.MILLISECONDS) }
        scanner.rescan()
        awaitRealTime { homeLoads.get() == 2 } // the scan's reload is in flight
        vm.onResume()
        awaitRealTime { "Library updated" in toasts }
        assertEquals(3, homeLoads.get())
        settle() // the resume's reload is still answering
    }

    @Test fun aScanWhoseReloadFailsToastsTheFailureInsteadOfLibraryUpdated() = runTest {
        val scanner = scanner()
        val vm = newVm(scanner = scanner)
        val before = vm.loaded()
        homeBody = { json("""{"error":"Database is locked"}""").setResponseCode(500) }
        scanner.rescan()
        awaitRealTime { "Could not refresh" in toasts }
        withContext(Dispatchers.Default) { delay(100) }
        assertEquals(listOf("Scanning…", "Could not refresh"), toasts.toList())
        assertEquals(before, vm.state.value)
    }

    /** Lets reloads still in flight finish before the test (and its Main dispatcher) ends. */
    private suspend fun settle() = withContext(Dispatchers.Default) { delay(500) }

    // Card menu (I3)

    private fun card(vm: HomeViewModel, key: String) =
        (vm.state.value as UiState.Loaded).rows.flatMap { it.cards }.first { it.key() == key }

    @Test fun menuTargetsAreTheShowTheMovieOrAnEpisodesShow() = runTest {
        val vm = newVm()
        vm.loaded()
        assertEquals(HomeViewModel.CardTarget.Show(1, "Severance", watched = false), vm.menuTarget(card(vm, "show:1")))
        assertEquals(HomeViewModel.CardTarget.Movie(20, "Heat", watched = false), vm.menuTarget(card(vm, "item:20")))
        assertEquals(HomeViewModel.CardTarget.Show(1, "Severance", watched = false), vm.menuTarget(card(vm, "item:7")))
    }

    @Test fun aCollectionCardOpensItsPageAndHasAMarkAllMenu() = runTest {
        withCollection = true
        val vm = newVm("movies")
        vm.loaded()
        val events = mutableListOf<NavEvent>()
        backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) { vm.navEvents.toList(events) }
        val card = card(vm, "collection:119")
        vm.open(card)
        assertEquals(listOf<NavEvent>(NavEvent.Collection("movies", 119)), events)
        assertEquals(
            HomeViewModel.CardTarget.Collection(119, "movies", "The Lord of the Rings Collection", watched = false),
            vm.menuTarget(card),
        )
        val done = Card.CollectionCard(ApiClient.defaultJson.decodeFromString(CollectionSummary.serializer(), allWatchedCollection))
        assertEquals(true, (vm.menuTarget(done) as HomeViewModel.CardTarget.Collection).watched)
    }

    @Test fun markCollectionWatchedPostsThenReloads() = runTest {
        withCollection = true
        val vm = newVm("movies")
        vm.loaded()
        vm.markCollectionWatched("movies", 119, watched = true)
        awaitRealTime { requests.count { it == "GET /api/categories/movies?collections=1" } == 2 }
        assertTrue("POST /api/categories/movies/collections/119/watched" in requests)
        assertTrue(writeBodies.any { it.contains("\"watched\":true") })
        settle()
    }

    @Test fun markShowWatchedPostsThenReloads() = runTest {
        val vm = newVm()
        vm.loaded()
        vm.markShowWatched(1, watched = true)
        awaitRealTime { homeLoads.get() == 2 }
        assertTrue("POST /api/shows/1/watched" in requests)
        assertTrue(writeBodies.any { it.contains("\"watched\":true") })
        settle()
    }

    @Test fun markMovieWatchedPostsThenReloads() = runTest {
        val vm = newVm()
        vm.loaded()
        vm.markMovieWatched(20, watched = false)
        awaitRealTime { homeLoads.get() == 2 }
        assertTrue("POST /api/items/20/watched" in requests)
        assertTrue(writeBodies.any { it.contains("\"watched\":false") })
        settle()
    }

    @Test fun deletingAShowAsksWithItsFileCountThenDeletesAndReloads() = runTest {
        val vm = newVm()
        vm.loaded()
        val target = HomeViewModel.CardTarget.Show(1, "Severance", watched = false)
        vm.requestDelete(target)
        assertEquals(HomeViewModel.DeleteConfirm(target, fileCount = 9), vm.deleteConfirm.first { it != null })
        vm.confirmDelete()
        assertEquals(null, vm.deleteConfirm.value)
        awaitRealTime { homeLoads.get() == 2 }
        assertTrue("DELETE /api/shows/1" in requests)
        awaitRealTime { "Moved to Recycle Bin" in toasts }
        settle()
    }

    @Test fun deletingAMovieAsksForOneFileThenDeletesAndReloads() = runTest {
        val vm = newVm()
        vm.loaded()
        val target = HomeViewModel.CardTarget.Movie(20, "Heat", watched = false)
        vm.requestDelete(target)
        assertEquals(HomeViewModel.DeleteConfirm(target, fileCount = 1), vm.deleteConfirm.value)
        vm.confirmDelete()
        awaitRealTime { homeLoads.get() == 2 }
        assertTrue("DELETE /api/movies/20" in requests)
        settle()
    }

    @Test fun cancellingADeleteDeletesNothing() = runTest {
        val vm = newVm()
        vm.loaded()
        vm.requestDelete(HomeViewModel.CardTarget.Movie(20, "Heat", watched = false))
        vm.cancelDelete()
        vm.confirmDelete()
        withContext(Dispatchers.Default) { delay(200) }
        assertTrue(requests.none { it.startsWith("DELETE") })
    }

    @Test fun aFailedCardActionToastsAndDoesNotReload() = runTest {
        val vm = newVm()
        vm.loaded()
        writeReply = { json("""{"error":"File is in use"}""").setResponseCode(409) }
        vm.deleteMovie(20)
        awaitRealTime { "File is in use" in toasts }
        withContext(Dispatchers.Default) { delay(200) }
        assertEquals(1, homeLoads.get())
    }

    private fun TestScope.refocusCount(vm: HomeViewModel): AtomicInteger {
        val n = AtomicInteger(0)
        backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) { vm.refocus.collect { n.incrementAndGet() } }
        return n
    }

    @Test fun aReloadThatDropsTheFocusedCardAsksForFocusOnACard() = runTest {
        withCollection = true
        val vm = newVm("movies")
        vm.loaded()
        val refocus = refocusCount(vm)
        vm.onFocus(card(vm, "collection:119"))
        vm.load() // a reload that keeps the focused card asks for nothing
        awaitRealTime { requests.count { it == "GET /api/categories/movies?collections=1" } == 2 }
        settle()
        assertEquals(0, refocus.get())
        withCollection = false // the collection is down to one film: its card is gone
        vm.load()
        awaitRealTime { refocus.get() == 1 }
        assertEquals("show:1", vm.loaded().focused?.key())
    }

    @Test fun choosingAGenreThatDropsTheFocusedCardLeavesFocusOnTheChips() = runTest {
        withCollection = true
        val vm = newVm("movies")
        vm.loaded()
        val refocus = refocusCount(vm)
        vm.onFocus(card(vm, "collection:119"))
        vm.selectGenre("Drama")
        withContext(Dispatchers.Default) { withTimeout(5_000) { vm.state.first { it is UiState.Loaded && it.genre == "Drama" } } }
        settle()
        assertEquals(0, refocus.get())
    }

    @Test fun genresAndTheRandomFlagLoadIntoThePage() = runTest {
        tvBody = tvWithGenres
        val loaded = newVm("tv").loaded()
        assertEquals(listOf("Drama", "Comedy", "Sci-Fi & Fantasy"), loaded.genres.map { it.name })
        assertEquals(14, loaded.genres.first().count)
        assertEquals(null, loaded.genre)
        assertEquals(false, loaded.random)
        assertTrue(newVm("movies").loaded().random)
    }

    @Test fun anOlderServerSendsNoGenresAndNoRandom() = runTest {
        val loaded = newVm("tv").loaded()
        assertTrue(loaded.genres.isEmpty())
        assertEquals(false, loaded.random)
    }

    @Test fun selectingAGenreLoadsItEncodedAndIsRememberedForThatCategoryOnly() = runTest {
        tvBody = tvWithGenres
        val vm = newVm("tv")
        vm.loaded()
        vm.selectGenre("Sci-Fi & Fantasy")
        val chosen = withContext(Dispatchers.Default) { withTimeout(5_000) { vm.state.first { it is UiState.Loaded && it.genre != null } } } as UiState.Loaded
        assertTrue("GET /api/categories/tv?genre=Sci-Fi%20%26%20Fantasy&collections=1" in requests)
        assertEquals("Sci-Fi & Fantasy", chosen.genre)
        assertEquals(listOf("all"), chosen.rows.map { it.key })
        assertEquals("Sci-Fi & Fantasy", genreMemory.get("tv"))

        requests.clear()
        val second = newVm("tv")
        assertEquals("Sci-Fi & Fantasy", second.loaded().genre)
        assertEquals(listOf("GET /api/categories/tv?genre=Sci-Fi%20%26%20Fantasy&collections=1"), requests.toList())

        requests.clear()
        assertEquals(null, newVm("anime").loaded().genre)
        assertEquals(listOf("GET /api/categories/anime?collections=1"), requests.toList())
    }

    @Test fun allClearsTheChosenGenre() = runTest {
        tvBody = tvWithGenres
        genreMemory.set("tv", "Sci-Fi & Fantasy")
        val vm = newVm("tv")
        assertEquals("Sci-Fi & Fantasy", vm.loaded().genre)
        requests.clear()
        vm.selectGenre(null)
        awaitRealTime { "GET /api/categories/tv?collections=1" in requests }
        assertEquals(null, genreMemory.get("tv"))
        withContext(Dispatchers.Default) { withTimeout(5_000) { vm.state.first { it is UiState.Loaded && it.genre == null } } }
    }

    @Test fun aRememberedGenreTheSectionNoLongerHasIsDroppedWithOneMoreLoad() = runTest {
        tvBody = tvWithGenres
        genreMemory.set("tv", "Western")
        val vm = newVm("tv")
        awaitRealTime { requests.toList() == listOf("GET /api/categories/tv?genre=Western&collections=1", "GET /api/categories/tv?collections=1") }
        assertEquals(null, genreMemory.get("tv"))
        assertEquals(null, vm.loaded().genre)
    }

    @Test fun aRememberedGenreIsDroppedWhenTheSectionHasFewerThanTwoGenres() = runTest {
        // one genre: no chip row, so nothing on screen could clear the filter
        genreMemory.set("anime", "Animation")
        val vm = newVm("anime")
        awaitRealTime { requests.toList() == listOf("GET /api/categories/anime?genre=Animation&collections=1", "GET /api/categories/anime?collections=1") }
        assertEquals(null, genreMemory.get("anime"))
        assertEquals(null, vm.loaded().genre)
    }

    @Test fun randomMovieOpensThePickedFilmAndCarriesTheChosenGenre() = runTest {
        val vm = newVm("movies")
        vm.loaded()
        val events = mutableListOf<NavEvent>()
        backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) { vm.navEvents.toList(events) }
        vm.randomMovie()
        awaitRealTime { events.isNotEmpty() }
        assertEquals(listOf<NavEvent>(NavEvent.Movie(20, random = true, genre = null)), events)
        assertTrue("GET /api/movies/random" in requests)

        vm.selectGenre("Drama")
        withContext(Dispatchers.Default) { withTimeout(5_000) { vm.state.first { it is UiState.Loaded && it.genre == "Drama" } } }
        vm.randomMovie()
        awaitRealTime { events.size == 2 }
        assertEquals(NavEvent.Movie(20, random = true, genre = "Drama"), events[1])
        assertTrue("GET /api/movies/random?genre=Drama" in requests)
    }

    @Test fun randomMovieToastsWhenThereIsNothingToPick() = runTest {
        randomBody = { MockResponse().setResponseCode(404).setBody("""{"error":"No movies"}""") }
        val vm = newVm("movies")
        vm.loaded()
        vm.randomMovie()
        awaitRealTime { "No films to pick from" in toasts }
    }

    private companion object {
        val showDetail = """{"show":{"id":1,"category":"tv","title":"Severance","episodeCount":9,"addedAt":5},"seasons":[],"fileCount":9}"""

        val episode = """{"id":7,"type":"episode","category":"tv","title":"Pilot","showId":1,"showTitle":"Severance","season":1,"episode":1,"runtime":3000,"still":"/api/images/w500/s.jpg","progress":{"position":1620,"duration":3000,"watched":false},"addedAt":5}"""
        val show = """{"id":1,"category":"tv","title":"Severance","year":2022,"poster":"/api/images/w500/p.jpg","backdrop":"/api/images/w1280/b.jpg","episodeCount":9,"unwatchedCount":8,"matched":true,"addedAt":5}"""
        val movie = """{"id":20,"type":"movie","category":"movies","title":"Heat","year":1995,"runtime":10200,"addedAt":4}"""

        val homeFixture = """{"category":"home","rows":[
            {"key":"continue","title":"Continue watching","cards":[{"kind":"item","item":$episode,"reason":"resume"}]},
            {"key":"recent","title":"Recently added","cards":[{"kind":"show","show":$show},{"kind":"item","item":$movie}]}]}"""

        val tvFixture = """{"category":"tv","rows":[
            {"key":"continue","title":"Continue watching","cards":[]},
            {"key":"recent","title":"Recently added","cards":[{"kind":"show","show":$show}]},
            {"key":"all","title":"All","cards":[{"kind":"show","show":$show}]}]}"""

        val genres3 = """[{"name":"Drama","count":14},{"name":"Comedy","count":9},{"name":"Sci-Fi & Fantasy","count":7}]"""
        val randomItem = """{"id":20,"type":"movie","category":"movies","title":"Heat","addedAt":1}"""
        val tvWithGenres = tvFixture.trimEnd().removeSuffix("}") + ""","genres":$genres3}"""
        val animeOneGenreFixture = tvFixture.replace("\"tv\"", "\"anime\"").trimEnd().removeSuffix("}") +
            ""","genres":[{"name":"Animation","count":2}]}"""
        val tvGenreFixture = """{"category":"tv","genres":$genres3,"rows":[
            {"key":"all","title":"Sci-Fi & Fantasy","cards":[{"kind":"show","show":$show}]}]}"""
        val collection = """{"id":119,"category":"movies","title":"The Lord of the Rings Collection","filmCount":3,"unwatchedCount":1,"addedAt":9}"""
        val allWatchedCollection = collection.replace("\"unwatchedCount\":1", "\"unwatchedCount\":0")
        val moviesWithCollectionFixture = """{"category":"movies","rows":[
            {"key":"all","title":"All","cards":[{"kind":"collection","collection":$collection},{"kind":"item","item":$movie}]}]}"""
        val moviesFixture = tvFixture.replace("\"tv\"", "\"movies\"").trimEnd().removeSuffix("}") + ""","genres":$genres3,"random":true}"""
    }
}
