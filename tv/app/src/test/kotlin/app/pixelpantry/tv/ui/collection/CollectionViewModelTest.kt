package app.pixelpantry.tv.ui.collection

import app.pixelpantry.tv.api.ApiClient
import app.pixelpantry.tv.ui.collection.CollectionViewModel.NavEvent
import app.pixelpantry.tv.ui.collection.CollectionViewModel.UiState
import app.pixelpantry.tv.ui.components.Toaster
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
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
class CollectionViewModelTest {
    private lateinit var server: MockWebServer
    private lateinit var api: ApiClient

    private val requests = ConcurrentLinkedQueue<String>()
    private val bodies = ConcurrentLinkedQueue<String>()
    private val loads = AtomicInteger(0)
    private var pageBody: () -> MockResponse = { json(page(resume = twoTowers)) }
    private var writeReply: () -> MockResponse = { json("""{"ok":true}""") }

    private val strings = CollectionViewModel.Strings(
        play = { "Play $it" },
        resume = { "Resume $it" },
        movedToRecycleBin = "Moved to Recycle Bin",
        couldNotRefresh = "Could not refresh",
    )

    private val toastScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val toaster = Toaster(toastScope)
    private val toasts = ConcurrentLinkedQueue<String>()
    private val reconnects = AtomicInteger(0)

    @Before fun setUp() {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val line = "${request.method} ${request.path}"
                requests += line
                bodies += request.body.readUtf8()
                return when (line) {
                    "GET /api/categories/movies/collections/119" -> { loads.incrementAndGet(); pageBody() }
                    "POST /api/items/21/watched", "POST /api/categories/movies/collections/119/watched" -> writeReply()
                    "DELETE /api/movies/21", "DELETE /api/movies/22" -> json("""{"trashed":["b.mkv"]}""")
                    else -> MockResponse().setResponseCode(404).setHeader("Content-Type", "application/json").setBody("""{"error":"Not found"}""")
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

    private fun TestScope.newVm(): CollectionViewModel {
        backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) { toaster.current.filterNotNull().collect { toasts += it } }
        return CollectionViewModel(api, "movies", 119, toaster, strings) { reconnects.incrementAndGet() }
    }

    private fun TestScope.events(vm: CollectionViewModel): MutableList<NavEvent> {
        val events = mutableListOf<NavEvent>()
        backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) { vm.navEvents.toList(events) }
        return events
    }

    private suspend fun CollectionViewModel.loaded(): UiState.Loaded = state.first { it !is UiState.Loading } as UiState.Loaded

    private suspend fun awaitRealTime(condition: () -> Boolean) = withContext(Dispatchers.Default) {
        withTimeout(5_000) { while (!condition()) delay(10) }
    }

    @Test fun loadsThePageAndPlaysTheResumeFilm() = runTest {
        val vm = newVm()
        val events = events(vm)
        val loaded = vm.loaded()
        assertEquals("Play The Two Towers", loaded.primaryLabel)
        assertEquals(listOf(20, 21, 22), loaded.detail.films.map { it.id })
        assertEquals(listOf("GET /api/categories/movies/collections/119"), requests.toList())
        vm.primaryAction()
        assertEquals(listOf<NavEvent>(NavEvent.Player(21, fromStart = false)), events)
    }

    @Test fun aFilmInProgressIsResumed() = runTest {
        pageBody = { json(page(resume = twoTowersStarted)) }
        val vm = newVm()
        val events = events(vm)
        assertEquals("Resume The Two Towers", vm.loaded().primaryLabel)
        vm.primaryAction()
        assertEquals(listOf<NavEvent>(NavEvent.Player(21, fromStart = false)), events)
    }

    @Test fun whenEveryFilmIsWatchedTheMainButtonPlaysTheFirstFromTheStart() = runTest {
        pageBody = { json(page(resume = fellowshipWatched, allWatched = true)) }
        val vm = newVm()
        val events = events(vm)
        assertEquals("Play The Fellowship of the Ring", vm.loaded().primaryLabel)
        vm.primaryAction()
        assertEquals(listOf<NavEvent>(NavEvent.Player(20, fromStart = true)), events)
    }

    @Test fun openingAFilmOpensItsMoviePage() = runTest {
        val vm = newVm()
        val events = events(vm)
        vm.open(vm.loaded().detail.films[2])
        assertEquals(listOf<NavEvent>(NavEvent.Movie(22)), events)
    }

    @Test fun aFilmMenuActionPlaysFromTheStart() = runTest {
        val vm = newVm()
        val events = events(vm)
        vm.playFromStart(vm.loaded().detail.films[1])
        assertEquals(listOf<NavEvent>(NavEvent.Player(21, fromStart = true)), events)
    }

    @Test fun aReloadThatAnswers404LeavesThePage() = runTest {
        val vm = newVm()
        val events = events(vm)
        vm.loaded()
        vm.onResume() // the first resume is the initial load
        pageBody = { MockResponse().setResponseCode(404).setHeader("Content-Type", "application/json").setBody("""{"error":"Collection not found"}""") }
        vm.onResume()
        awaitRealTime { events.isNotEmpty() }
        assertEquals(listOf<NavEvent>(NavEvent.Back), events)
        assertTrue(toasts.isEmpty())
    }

    @Test fun anotherFailedReloadKeepsThePageAndToasts() = runTest {
        val vm = newVm()
        val first = vm.loaded()
        vm.onResume()
        pageBody = { MockResponse().setResponseCode(500).setHeader("Content-Type", "application/json").setBody("""{"error":"boom"}""") }
        vm.onResume()
        awaitRealTime { toasts.isNotEmpty() }
        assertEquals(listOf("Could not refresh"), toasts.toList())
        assertEquals(first, vm.state.value)
    }

    @Test fun markWatchedWritesThenReloads() = runTest {
        val vm = newVm()
        val film = vm.loaded().detail.films[1]
        vm.markWatched(film, true)
        awaitRealTime { loads.get() == 2 }
        assertTrue("POST /api/items/21/watched" in requests)
        assertTrue(bodies.any { it.contains("\"watched\":true") })
    }

    @Test fun deletingAFilmMovesItToTheRecycleBinThenReloads() = runTest {
        val vm = newVm()
        val film = vm.loaded().detail.films[1]
        vm.deleteFromPc(film)
        awaitRealTime { loads.get() == 2 }
        assertTrue("DELETE /api/movies/21" in requests)
        assertEquals(listOf("Moved to Recycle Bin"), toasts.toList())
    }

    private fun TestScope.refocus(vm: CollectionViewModel): MutableList<CollectionViewModel.FocusTarget> {
        val targets = mutableListOf<CollectionViewModel.FocusTarget>()
        backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) { vm.refocus.toList(targets) }
        return targets
    }

    @Test fun afterADeleteFocusGoesToTheFilmThatTookTheDeletedOnesPlace() = runTest {
        val vm = newVm()
        val targets = refocus(vm)
        val film = vm.loaded().detail.films[1]
        pageBody = { json(pageOf(fellowship, returnOfTheKing)) }
        vm.deleteFromPc(film)
        awaitRealTime { targets.isNotEmpty() }
        assertEquals(listOf<CollectionViewModel.FocusTarget>(CollectionViewModel.FocusTarget.Film(22)), targets)
    }

    @Test fun afterDeletingTheLastFilmFocusGoesToTheFilmBeforeIt() = runTest {
        val vm = newVm()
        val targets = refocus(vm)
        val film = vm.loaded().detail.films[2]
        pageBody = { json(pageOf(fellowship, twoTowers)) }
        vm.deleteFromPc(film)
        awaitRealTime { targets.isNotEmpty() }
        assertEquals(listOf<CollectionViewModel.FocusTarget>(CollectionViewModel.FocusTarget.Film(21)), targets)
    }

    @Test fun aReloadWithoutADeleteAndAFailedDeleteMoveNoFocus() = runTest {
        val vm = newVm()
        val targets = refocus(vm)
        val films = vm.loaded().detail.films
        vm.markWatched(films[1], true)
        awaitRealTime { loads.get() == 2 }
        vm.deleteFromPc(films[0]) // the server answers 404 for film 20
        awaitRealTime { toasts.isNotEmpty() }
        vm.onResume()
        vm.onResume()
        awaitRealTime { loads.get() == 3 }
        withContext(Dispatchers.Default) { delay(300) }
        assertEquals(emptyList<CollectionViewModel.FocusTarget>(), targets)
    }

    @Test fun anUnreachableFirstLoadShowsUnreachable() = runTest {
        api.baseUrl = "http://127.0.0.1:1"
        val vm = newVm()
        val s = vm.state.first { it !is UiState.Loading }
        assertTrue(s is UiState.Unreachable)
    }

    private companion object {
        fun film(id: Int, title: String, year: Int, progress: String?) =
            """{"id":$id,"type":"movie","category":"movies","title":"$title","year":$year,"runtime":170,"addedAt":1${progress?.let { ""","progress":$it""" } ?: ""}}"""

        val fellowshipWatched = film(20, "The Fellowship of the Ring", 2001, """{"position":0,"duration":10000,"watched":true}""")
        val fellowship = film(20, "The Fellowship of the Ring", 2001, null)
        val twoTowers = film(21, "The Two Towers", 2002, null)
        val twoTowersStarted = film(21, "The Two Towers", 2002, """{"position":600,"duration":10000,"watched":false}""")
        val returnOfTheKing = film(22, "The Return of the King", 2003, null)

        fun pageOf(vararg films: String): String =
            """{"collection":{"id":119,"category":"movies","title":"The Lord of the Rings Collection","filmCount":${films.size},"unwatchedCount":${films.size},"addedAt":9},"films":${films.joinToString(",", "[", "]")},"resume":${films.first()}}"""

        fun page(resume: String, allWatched: Boolean = false): String {
            val films = if (allWatched) {
                listOf(fellowshipWatched, film(21, "The Two Towers", 2002, """{"position":0,"duration":10000,"watched":true}"""), film(22, "The Return of the King", 2003, """{"position":0,"duration":10000,"watched":true}"""))
            } else {
                listOf(fellowship.takeIf { resume != fellowshipWatched } ?: fellowshipWatched, if (resume == twoTowersStarted) twoTowersStarted else twoTowers, returnOfTheKing)
            }
            return """{"collection":{"id":119,"category":"movies","title":"The Lord of the Rings Collection","filmCount":3,"unwatchedCount":${if (allWatched) 0 else 2},"addedAt":9},"films":${films.joinToString(",", "[", "]")},"resume":$resume}"""
        }
    }
}
