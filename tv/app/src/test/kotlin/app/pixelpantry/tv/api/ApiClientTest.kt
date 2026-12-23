package app.pixelpantry.tv.api

import app.pixelpantry.tv.ui.components.isUnreachable
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.double
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import okio.Buffer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class ApiClientTest {
    @get:Rule val tmp = TemporaryFolder()

    private lateinit var server: MockWebServer
    private lateinit var client: ApiClient
    private val json = Json { ignoreUnknownKeys = true; explicitNulls = false }

    @Before fun setUp() {
        server = MockWebServer().also { it.start() }
        client = ApiClient(OkHttpClient(), json).also { it.baseUrl = server.url("/").toString().trimEnd('/') }
    }

    @After fun tearDown() { runCatching { server.shutdown() } }

    private fun reply(body: String, code: Int = 200) =
        server.enqueue(MockResponse().setResponseCode(code).setHeader("Content-Type", "application/json").setBody(body))

    private val item = """{"id":7,"type":"episode","category":"tv","title":"Pilot","showId":1,"showTitle":"Show","season":1,"episode":1,"episodeEnd":null,"year":null,"runtime":42,"overview":null,"poster":null,"backdrop":null,"still":"/img/s.jpg","airDate":null,"progress":{"position":10.5,"duration":2500,"watched":false},"addedAt":1}"""
    private val show = """{"id":1,"category":"tv","title":"Show","year":2020,"overview":null,"poster":"/img/p.jpg","backdrop":null,"rating":8.1,"genres":["Drama"],"episodeCount":10,"unwatchedCount":9,"matched":true,"addedAt":1}"""

    @Test fun resolvePrefixesRelativeAndKeepsAbsolute() {
        client.baseUrl = "http://host:8765/"
        assertEquals("http://host:8765/img/p.jpg", client.resolve("/img/p.jpg"))
        assertEquals("https://other/x.jpg", client.resolve("https://other/x.jpg"))
        assertEquals("http://other/x.jpg", client.resolve("http://other/x.jpg"))
    }

    @Test fun homeParsesShowAndItemCards() = runTest {
        reply("""{"category":"home","rows":[{"key":"continue","title":"Continue","cards":[
            {"kind":"show","show":$show,"nextUp":$item},
            {"kind":"item","item":$item,"reason":"resume"}]}]}""")
        val page = client.home()
        assertEquals("/api/home", server.takeRequest().path)
        val cards = page.rows.single().cards
        val sc = cards[0] as Card.ShowCard
        assertEquals("Show", sc.show.title)
        assertEquals(7, sc.nextUp?.id)
        val ic = cards[1] as Card.ItemCard
        assertEquals("resume", ic.reason)
        assertEquals(10.5, ic.item.progress?.position ?: 0.0, 0.0)
    }

    @Test fun categoryWithAGenreEncodesItAsAQueryValue() = runTest {
        reply("""{"category":"tv","rows":[],"genres":[{"name":"Sci-Fi & Fantasy","count":7},{"name":"Drama","count":3}],"random":false}""")
        val page = client.category("tv", "Sci-Fi & Fantasy")
        assertEquals("/api/categories/tv?genre=Sci-Fi%20%26%20Fantasy&collections=1", server.takeRequest().path)
        assertEquals(listOf(GenreCount("Sci-Fi & Fantasy", 7), GenreCount("Drama", 3)), page.genres)
        reply("""{"category":"tv","rows":[]}""")
        val older = client.category("tv")
        assertEquals("/api/categories/tv?collections=1", server.takeRequest().path)
        assertNull(older.genres)
        assertFalse(older.random)
    }

    private val collection = """{"id":119,"category":"movies","title":"The Lord of the Rings Collection","poster":"/img/c.jpg","backdrop":null,"filmCount":3,"unwatchedCount":1,"addedAt":9}"""

    @Test fun aCollectionCardDecodesAndCategoryAsksForCollections() = runTest {
        reply("""{"category":"movies","rows":[{"key":"all","title":"All","cards":[{"kind":"collection","collection":$collection}]}]}""")
        val page = client.category("movies")
        assertEquals("/api/categories/movies?collections=1", server.takeRequest().path)
        val card = page.rows.single().cards.single() as Card.CollectionCard
        assertEquals(CollectionSummary(119, "movies", "The Lord of the Rings Collection", "/img/c.jpg", null, 3, 1, 9), card.collection)
    }

    @Test fun collectionRequestsItsPageAndDecodesIt() = runTest {
        reply("""{"collection":$collection,"films":[$item,$item],"resume":$item}""")
        val detail = client.collection("movies", 119)
        assertEquals("/api/categories/movies/collections/119", server.takeRequest().path)
        assertEquals(119, detail.collection.id)
        assertEquals(2, detail.films.size)
        assertEquals(7, detail.resume.id)
    }

    @Test fun setCollectionWatchedPostsTheFlag() = runTest {
        reply("""{"ok":true}""")
        client.setCollectionWatched("movies", 119, true)
        val request = server.takeRequest()
        assertEquals("POST", request.method)
        assertEquals("/api/categories/movies/collections/119/watched", request.path)
        assertEquals("""{"watched":true}""", request.body.readUtf8())
    }

    @Test fun randomMovieSendsGenreAndNotOnlyWhenSetAndReturnsNullOn404() = runTest {
        val film = """{"id":20,"type":"movie","category":"movies","title":"Heat","addedAt":1}"""
        reply(film)
        assertEquals(20, client.randomMovie(null, null)?.id)
        assertEquals("/api/movies/random", server.takeRequest().path)
        reply(film)
        client.randomMovie("Sci-Fi & Fantasy", 5)
        assertEquals("/api/movies/random?genre=Sci-Fi%20%26%20Fantasy&not=5", server.takeRequest().path)
        reply(film)
        client.randomMovie(null, 5)
        assertEquals("/api/movies/random?not=5", server.takeRequest().path)
        reply("""{"error":"No movies"}""", code = 404)
        assertNull(client.randomMovie("Drama", null))
    }

    @Test fun showParsesTheMissingSummaryWhenPresentAndWithoutIt() = runTest {
        reply("""{"show":$show,"seasons":[],"fileCount":3,"missing":{"count":4,"ranges":["S02E05–E08"]}}""")
        assertEquals(MissingSummary(4, listOf("S02E05–E08")), client.show(1).missing)
        reply("""{"show":$show,"seasons":[],"fileCount":3}""")
        assertNull(client.show(1).missing)
    }

    @Test fun itemParsesAudioAndSubtitles() = runTest {
        reply("""{"item":$item,"streamUrl":"/api/items/7/stream","fileName":"a.mkv","fileSize":123,
            "audio":[{"index":1,"codec":"aac","language":"eng","title":null,"channels":6,"default":true,"forced":false}],
            "subtitles":[{"id":"embedded:3","label":"English","lang":"en","url":null,"format":"embedded"}],
            "next":null,"prev":null,"subtitleChoice":"embedded:3","audioChoice":null}""")
        val d = client.item(7)
        assertEquals("/api/items/7", server.takeRequest().path)
        assertTrue(d.audio.single().isDefault)
        assertEquals(6, d.audio.single().channels)
        assertEquals("embedded", d.subtitles.single().format)
        assertNull(d.subtitles.single().url)
        assertEquals("embedded:3", d.subtitleChoice)
        assertNull(d.next)
    }

    @Test fun progressPostsExactBodyAndParsesSessionId() = runTest {
        reply("""{"sessionId":42,"watched":false}""")
        val r = client.progress(7, 12.5, 100.0, 3)
        val req = server.takeRequest()
        assertEquals("POST", req.method)
        assertEquals("/api/items/7/progress", req.path)
        val body = json.parseToJsonElement(req.body.readUtf8()).jsonObject
        assertEquals(setOf("position", "duration", "sessionId"), body.keys)
        assertEquals(12.5, body["position"]!!.jsonPrimitive.double, 0.0)
        assertEquals(100.0, body["duration"]!!.jsonPrimitive.double, 0.0)
        assertEquals(3, body["sessionId"]!!.jsonPrimitive.int)
        assertEquals(42, r.sessionId)
    }

    @Test fun progressOmitsNullSessionId() = runTest {
        reply("""{"sessionId":1,"watched":false}""")
        client.progress(7, 1.0, 2.0, null)
        val body = json.parseToJsonElement(server.takeRequest().body.readUtf8()).jsonObject
        assertFalse(body.containsKey("sessionId"))
    }

    @Test fun notFoundThrowsApiExceptionWithServerMessage() = runTest {
        reply("""{"error":"Not found"}""", 404)
        try {
            client.show(99)
            fail("expected ApiException")
        } catch (e: ApiException) {
            assertEquals(404, e.status)
            assertEquals("Not found", e.message)
        }
    }

    @Test fun infoOnCandidateAsksTheCandidateAndLeavesBaseUrlAlone() = runTest {
        val candidate = MockWebServer().also { it.start() }
        try {
            candidate.enqueue(MockResponse().setHeader("Content-Type", "application/json").setBody("""{"name":"Pixel Pantry","version":"1"}"""))
            val before = client.baseUrl
            assertEquals("Pixel Pantry", client.info(candidate.url("/").toString().trimEnd('/')).name)
            assertEquals(before, client.baseUrl)
            assertEquals("/api/info", candidate.takeRequest().path)
            assertEquals(0, server.requestCount)
        } finally {
            candidate.shutdown()
        }
    }

    @Test fun unreachableServerThrowsStatusZeroWithBaseUrl() = runTest {
        server.shutdown()
        try {
            client.info()
            fail("expected ApiException")
        } catch (e: ApiException) {
            assertEquals(0, e.status)
            assertTrue(e.message!!.contains(client.baseUrl))
        }
    }

    @Test fun anUnparsableAnswerIsAnUnexpectedResponseNotUnreachable() = runTest {
        reply("<html>Router login</html>")
        try {
            client.info()
            fail("expected ApiException")
        } catch (e: ApiException) {
            assertEquals(-1, e.status)
            assertEquals("Unexpected response from ${client.baseUrl}", e.message)
            assertFalse(e.isUnreachable())
        }
    }

    @Test fun updateSettingsSendsOnlyPatchedKey() = runTest {
        reply("""{"skipBackSeconds":15,"skipForwardSeconds":30,"autoplayNext":true}""")
        val s = client.updateSettings(SettingsPatch(skipBackSeconds = 15))
        val req = server.takeRequest()
        assertEquals("PUT", req.method)
        assertEquals("/api/settings", req.path)
        val body: JsonObject = json.parseToJsonElement(req.body.readUtf8()).jsonObject
        assertEquals(setOf("skipBackSeconds"), body.keys)
        assertEquals(15, body["skipBackSeconds"]!!.jsonPrimitive.int)
        assertEquals(30, s.skipForwardSeconds)
    }

    @Test fun scanParsesStatusFromAccepted() = runTest {
        reply("""{"status":{"state":"scanning","startedAt":5,"finishedAt":null,"filesSeen":2,"filesProcessed":1,"phase":"probing","lastError":null}}""", 202)
        val s = client.scan()
        assertEquals("POST", server.takeRequest().method)
        assertEquals("scanning", s.state)
        assertEquals("probing", s.phase)
        assertEquals(1, s.filesProcessed)
    }

    @Test fun watchedAndTracksBodies() = runTest {
        reply("{}"); reply("{}"); reply("{}")
        client.setWatched(7, true)
        client.setShowWatched(1, false, season = 2)
        client.setTracks(7, "embedded:3", null)
        var r = server.takeRequest()
        assertEquals("/api/items/7/watched", r.path)
        assertTrue(json.parseToJsonElement(r.body.readUtf8()).jsonObject["watched"]!!.jsonPrimitive.boolean)
        r = server.takeRequest()
        assertEquals("/api/shows/1/watched", r.path)
        val b = json.parseToJsonElement(r.body.readUtf8()).jsonObject
        assertEquals(2, b["season"]!!.jsonPrimitive.int)
        assertFalse(b["watched"]!!.jsonPrimitive.boolean)
        r = server.takeRequest()
        assertEquals("/api/items/7/tracks", r.path)
        assertEquals(setOf("subtitle"), json.parseToJsonElement(r.body.readUtf8()).jsonObject.keys)
    }

    @Test fun queryAndDeletePaths() = runTest {
        reply("""{"shows":[],"movies":[]}""")
        reply("""{"trashed":["a"]}""")
        reply("""{"entries":[]}""")
        client.search("star wars")
        assertEquals("/api/search?q=star%20wars", server.takeRequest().path)
        assertEquals(listOf("a"), client.deleteShow(3).trashed)
        val d = server.takeRequest()
        assertEquals("DELETE", d.method)
        assertEquals("/api/shows/3", d.path)
        client.history()
        assertEquals("/api/history?limit=200", server.takeRequest().path)
    }

    // Pairing (the server needs the paired TV's token on every /api call but /api/info and /api/pair)

    @Test fun theTokenGoesOutAsBearerOnEveryCallToTheServer() = runTest {
        client.token = "tok"
        reply("""{"category":"home","rows":[]}"""); reply("{}"); reply("WEBVTT")
        client.home()
        assertEquals("Bearer tok", server.takeRequest().getHeader("Authorization"))
        client.setWatched(1, true)
        assertEquals("Bearer tok", server.takeRequest().getHeader("Authorization"))
        client.text("/api/items/1/subtitles/sidecar/a.vtt")
        assertEquals("Bearer tok", server.takeRequest().getHeader("Authorization"))
    }

    @Test fun withoutATokenNoAuthorizationHeaderIsSent() = runTest {
        reply("""{"category":"home","rows":[]}""")
        client.home()
        assertNull(server.takeRequest().getHeader("Authorization"))
    }

    @Test fun infoOnACandidateNeverCarriesTheToken() = runTest {
        client.token = "tok"
        val candidate = MockWebServer().also { it.start() }
        try {
            candidate.enqueue(MockResponse().setHeader("Content-Type", "application/json").setBody("""{"name":"Pixel Pantry","version":"1","serverId":"abc"}"""))
            val info = client.info(candidate.url("/").toString().trimEnd('/'))
            assertEquals("abc", info.serverId)
            assertNull(candidate.takeRequest().getHeader("Authorization"))
        } finally {
            candidate.shutdown()
        }
    }

    @Test fun pairPostsThePinWithoutATokenAndReturnsTheServersToken() = runTest {
        client.token = "old"
        val candidate = MockWebServer().also { it.start() }
        try {
            candidate.enqueue(MockResponse().setHeader("Content-Type", "application/json").setBody("""{"token":"new","serverId":"abc"}"""))
            val r = client.pair(candidate.url("/").toString().trimEnd('/'), "123456")
            assertEquals(PairResponse("new", "abc"), r)
            val req = candidate.takeRequest()
            assertEquals("POST", req.method)
            assertEquals("/api/pair", req.path)
            assertNull(req.getHeader("Authorization"))
            assertEquals("""{"pin":"123456"}""", req.body.readUtf8())
            assertEquals("pairing does not switch servers by itself", "old", client.token)
        } finally {
            candidate.shutdown()
        }
    }

    @Test fun aWrongPinSurfacesAsA403WithTheServersMessage() = runTest {
        reply("""{"error":"Wrong PIN"}""", 403)
        try {
            client.pair(client.baseUrl, "000000")
            fail("expected ApiException")
        } catch (e: ApiException) {
            assertEquals(403, e.status)
            assertEquals("Wrong PIN", e.message)
        }
    }

    // Keep-alive (server contract: `GET /api/ping` → 204, no body)

    @Test fun pingSendsAGetWithTheTokenAndReturnsOnNoContent() = runTest {
        client.token = "tok"
        server.enqueue(MockResponse().setResponseCode(204))
        client.ping()
        val req = server.takeRequest()
        assertEquals("GET", req.method)
        assertEquals("/api/ping", req.path)
        assertEquals("Bearer tok", req.getHeader("Authorization"))
    }

    @Test fun pingOfAServerWithoutTheRouteThrows404() = runTest {
        reply("""{"error":"Not found"}""", 404)
        try {
            client.ping()
            fail("expected ApiException")
        } catch (e: ApiException) {
            assertEquals(404, e.status)
        }
    }

    // App update (server contract: `GET /api/app`, `GET /api/app/apk`)

    private val appJson = """{"versionCode":57,"versionName":"0.1.57","size":3,"sha256":"abc","url":"/api/app/apk"}"""

    @Test fun appInfoParsesTheServersApp() = runTest {
        client.token = "tok"
        reply(appJson)
        assertEquals(AppInfo(57, "0.1.57", 3, "abc", "/api/app/apk"), client.appInfo())
        val req = server.takeRequest()
        assertEquals("/api/app", req.path)
        assertEquals("Bearer tok", req.getHeader("Authorization"))
    }

    @Test fun appInfoOfAServerWithoutAnAppIsNull() = runTest {
        reply("""{"error":"Not found"}""", 404)
        assertNull(client.appInfo())
    }

    @Test fun appInfoServerErrorThrows() = runTest {
        reply("""{"error":"boom"}""", 500)
        try {
            client.appInfo()
            fail("expected ApiException")
        } catch (e: ApiException) {
            assertEquals(500, e.status)
        }
    }

    @Test fun downloadWritesTheBodyWithProgressAndTheToken() = runTest {
        client.token = "tok"
        val bytes = ByteArray(200_000) { (it * 31).toByte() }
        server.enqueue(MockResponse().setBody(Buffer().write(bytes)))
        val dest = File(tmp.root, "a.apk")
        val progress = mutableListOf<Long>()
        client.download("/api/app/apk", dest) { progress += it }
        assertTrue(bytes.contentEquals(dest.readBytes()))
        assertEquals(bytes.size.toLong(), progress.last())
        assertEquals(progress.sorted(), progress)
        val req = server.takeRequest()
        assertEquals("/api/app/apk", req.path)
        assertEquals("Bearer tok", req.getHeader("Authorization"))
    }

    @Test fun downloadOfAMissingAppThrows404() = runTest {
        reply("""{"error":"Not found"}""", 404)
        try {
            client.download("/api/app/apk", File(tmp.root, "a.apk")) {}
            fail("expected ApiException")
        } catch (e: ApiException) {
            assertEquals(404, e.status)
        }
    }

    @Test fun downloadOfADroppedConnectionIsUnreachable() = runTest {
        server.enqueue(MockResponse().setBody(Buffer().write(ByteArray(200_000)))
            .setSocketPolicy(SocketPolicy.DISCONNECT_DURING_RESPONSE_BODY))
        try {
            client.download("/api/app/apk", File(tmp.root, "a.apk")) {}
            fail("expected ApiException")
        } catch (e: ApiException) {
            assertEquals(0, e.status)
        }
    }

    @Test fun cancellingADownloadStopsTheTransfer() = runTest {
        // 1 KB arrives, then the server stalls with the rest announced: only cancelling the call ends the read
        // (OkHttpClient()'s read timeout is 10 s).
        server.enqueue(MockResponse().setBody(Buffer().write(ByteArray(1024))).setHeader("Content-Length", 10_000_000))
        val firstBytes = CompletableDeferred<Unit>()
        val download = launch(Dispatchers.Default) {
            client.download("/api/app/apk", File(tmp.root, "a.apk")) { firstBytes.complete(Unit) }
        }
        firstBytes.await()
        val started = System.nanoTime()
        download.cancelAndJoin() // an ApiException instead of the cancellation would fail this test's scope
        val tookMs = (System.nanoTime() - started) / 1_000_000
        assertTrue("cancel took $tookMs ms", tookMs < 3_000)
        assertTrue(download.isCancelled)
    }
}
