package app.pixelpantry.tv.api

import app.pixelpantry.tv.update.UpdateSource
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.serializer
import okhttp3.Call
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okio.buffer
import okio.sink
import java.io.File
import java.io.IOException
import java.util.concurrent.TimeUnit

class ApiClient(private val http: OkHttpClient, private val json: Json) : UpdateSource {
    @Volatile var baseUrl: String = ""

    /** The paired TV's token, sent as `Authorization: Bearer` on every call to [baseUrl]; null before pairing. */
    @Volatile var token: String? = null

    /** Turns a server-relative path (e.g. "/img/p.jpg") into an absolute URL; absolute URLs pass through. */
    fun resolve(relative: String): String =
        if (relative.startsWith("http")) relative else baseUrl.trimEnd('/') + relative

    suspend fun info(): InfoResponse = get("/api/info")

    /**
     * `GET /api/info` on [candidate] instead of [baseUrl], which is left untouched: probing a server never
     * redirects requests made meanwhile (or after a cancelled probe) away from the current one.
     */
    suspend fun info(candidate: String): InfoResponse =
        execute("GET", "/api/info", null, emptyList(), InfoResponse.serializer(), candidate, authorize = false)

    /** Pairs with the server at [candidate] (not necessarily [baseUrl]): the PIN from its admin page for a token. */
    suspend fun pair(candidate: String, pin: String): PairResponse =
        execute("POST", "/api/pair", body { put("pin", pin) }, emptyList(), PairResponse.serializer(), candidate, authorize = false)
    suspend fun home(): CategoryPage = get("/api/home")

    /** A section's page; asks for collections (the server groups them in Movies, an older one ignores the ask). */
    suspend fun category(c: String, genre: String? = null): CategoryPage =
        get("/api/categories/$c", *listOfNotNull(genre?.let { "genre" to it }, "collections" to "1").toTypedArray())

    suspend fun collection(category: String, id: Int): CollectionDetail = get("/api/categories/$category/collections/$id")

    suspend fun setCollectionWatched(category: String, id: Int, watched: Boolean) {
        send<JsonElement>("POST", "/api/categories/$category/collections/$id/watched", body { put("watched", watched) })
    }

    /** A random film for the "Random movie" button; null when there is none to pick (404). */
    suspend fun randomMovie(genre: String?, not: Int?): ItemSummary? = try {
        get<ItemSummary>(
            "/api/movies/random",
            *listOfNotNull(genre?.let { "genre" to it }, not?.let { "not" to it.toString() }).toTypedArray(),
        )
    } catch (e: ApiException) {
        if (e.status == 404) null else throw e
    }
    suspend fun show(id: Int): ShowDetail = get("/api/shows/$id")
    suspend fun item(id: Int): ItemDetail = get("/api/items/$id")
    suspend fun search(q: String): SearchResponse = get("/api/search", "q" to q)

    suspend fun progress(itemId: Int, position: Double, duration: Double, sessionId: Int?): ProgressResponse =
        send("POST", "/api/items/$itemId/progress", body {
            put("position", position)
            put("duration", duration)
            if (sessionId != null) put("sessionId", sessionId)
        })

    suspend fun setWatched(itemId: Int, watched: Boolean) {
        send<JsonElement>("POST", "/api/items/$itemId/watched", body { put("watched", watched) })
    }

    suspend fun setShowWatched(showId: Int, watched: Boolean, season: Int? = null) {
        send<JsonElement>("POST", "/api/shows/$showId/watched", body {
            put("watched", watched)
            if (season != null) put("season", season)
        })
    }

    suspend fun setTracks(itemId: Int, subtitle: String?, audio: String?) {
        send<JsonElement>("POST", "/api/items/$itemId/tracks", body {
            if (subtitle != null) put("subtitle", subtitle)
            if (audio != null) put("audio", audio)
        })
    }

    /** The body of [url] (absolute, or a server path) as text, e.g. a sidecar subtitle file. */
    suspend fun text(url: String): String = withContext(Dispatchers.IO) {
        val request = try {
            Request.Builder().url(resolve(url)).authorized().build()
        } catch (e: IllegalArgumentException) {
            throw ApiException(0, "Cannot reach $baseUrl")
        }
        try {
            http.newCall(request).execute().use { resp ->
                val text = resp.body?.string().orEmpty()
                if (!resp.isSuccessful) throw ApiException(resp.code, errorMessage(text, resp.message, resp.code))
                text
            }
        } catch (e: IOException) {
            throw ApiException(0, "Cannot reach $baseUrl")
        }
    }

    /**
     * A request with no effect except telling the server the TV is still here.
     * Throws ApiException like every other call.
     */
    suspend fun ping() {
        text("/api/ping") // 204, no body
    }

    suspend fun subtitles(itemId: Int): SubtitleListResponse = get("/api/items/$itemId/subtitles")
    suspend fun searchSubtitles(itemId: Int): SubtitleSearchResponse = get("/api/items/$itemId/subtitles/search")

    suspend fun downloadSubtitle(itemId: Int, fileId: Long): SubtitleTrack =
        send("POST", "/api/items/$itemId/subtitles/download", body { put("fileId", fileId) })

    suspend fun deleteShow(id: Int): DeleteResponse = send("DELETE", "/api/shows/$id")
    suspend fun deleteMovie(id: Int): DeleteResponse = send("DELETE", "/api/movies/$id")
    suspend fun history(limit: Int = 200): HistoryResponse = get("/api/history", "limit" to limit.toString())
    suspend fun stats(): Stats = get("/api/stats")
    suspend fun settings(): Settings = get("/api/settings")

    suspend fun updateSettings(p: SettingsPatch): Settings =
        send("PUT", "/api/settings", json.encodeToString(SettingsPatch.serializer(), p).toRequestBody(JSON_TYPE))

    suspend fun scan(): ScanStatus = send<ScanEnvelope>("POST", "/api/scan").status
    suspend fun scanStatus(): ScanStatus = get("/api/scan/status")

    /** `GET /api/app`; null when this server carries no app (404). */
    override suspend fun appInfo(): AppInfo? = try {
        get<AppInfo>("/api/app")
    } catch (e: ApiException) {
        if (e.status == 404) null else throw e
    }

    /**
     * Streams the body of [url] (a server path, e.g. `/api/app/apk`) into [dest] without holding it in memory.
     * Cancelling the caller cancels the HTTP call itself: a read blocked on a silent server ends at once.
     */
    override suspend fun download(url: String, dest: File, onProgress: (Long) -> Unit) {
        val request = try {
            Request.Builder().url(resolve(url)).authorized().build()
        } catch (e: IllegalArgumentException) {
            throw ApiException(0, "Cannot reach $baseUrl")
        }
        val call = http.newCall(request)
        coroutineScope {
            // A blocking OkHttp read never notices the coroutine being cancelled; this child turns that into call.cancel().
            val canceller = launch(Dispatchers.Unconfined, start = CoroutineStart.UNDISPATCHED) {
                try {
                    awaitCancellation()
                } finally {
                    call.cancel()
                }
            }
            try {
                withContext(Dispatchers.IO) { transfer(call, dest, onProgress) }
            } finally {
                canceller.cancel()
            }
        }
    }

    private suspend fun transfer(call: Call, dest: File, onProgress: (Long) -> Unit) {
        try {
            call.execute().use { resp ->
                if (!resp.isSuccessful) {
                    throw ApiException(resp.code, errorMessage(resp.body?.string().orEmpty(), resp.message, resp.code))
                }
                val source = resp.body?.source() ?: throw ApiException(-1, "Unexpected response from $baseUrl")
                dest.sink().buffer().use { sink ->
                    var written = 0L
                    while (true) {
                        currentCoroutineContext().ensureActive()
                        val n = source.read(sink.buffer, 64 * 1024L)
                        if (n == -1L) break
                        sink.emit()
                        written += n
                        onProgress(written)
                    }
                }
            }
        } catch (e: IOException) {
            currentCoroutineContext().ensureActive() // the IOException of a cancelled call is a cancellation, not a lost server
            throw ApiException(0, "Cannot reach $baseUrl")
        }
    }

    @Serializable
    private data class ScanEnvelope(val status: ScanStatus)

    private inline fun body(build: kotlinx.serialization.json.JsonObjectBuilder.() -> Unit): RequestBody =
        buildJsonObject(build).toString().toRequestBody(JSON_TYPE)

    private suspend inline fun <reified T> get(path: String, vararg query: Pair<String, String>): T =
        send("GET", path, null, query.toList())

    private suspend inline fun <reified T> send(
        method: String,
        path: String,
        body: RequestBody? = null,
        query: List<Pair<String, String>> = emptyList(),
    ): T = execute(method, path, body, query, json.serializersModule.serializer<T>(), baseUrl)

    private suspend fun <T> execute(
        method: String,
        path: String,
        body: RequestBody?,
        query: List<Pair<String, String>>,
        serializer: KSerializer<T>,
        base: String,
        /** false for the public routes probed on candidates: the token goes to [baseUrl] only. */
        authorize: Boolean = true,
    ): T = withContext(Dispatchers.IO) {
        val url = try {
            (base.trimEnd('/') + path).toHttpUrl().newBuilder().apply {
                query.forEach { (k, v) -> addQueryParameter(k, v) }
            }.build()
        } catch (e: IllegalArgumentException) {
            throw ApiException(0, "Cannot reach $base")
        }
        val request = Request.Builder().url(url).method(method, body ?: if (method == "GET") null else EMPTY_BODY)
            .let { if (authorize) it.authorized() else it }.build()
        try {
            http.newCall(request).execute().use { resp ->
                val text = resp.body?.string().orEmpty()
                if (!resp.isSuccessful) throw ApiException(resp.code, errorMessage(text, resp.message, resp.code))
                json.decodeFromString(serializer, text)
            }
        } catch (e: IOException) {
            throw ApiException(0, "Cannot reach $base")
        } catch (e: kotlinx.serialization.SerializationException) {
            // Something answered, so not "unreachable" (status 0): an error page, another service on the port.
            throw ApiException(-1, "Unexpected response from $base")
        }
    }

    private fun Request.Builder.authorized(): Request.Builder = token?.let { header("Authorization", "Bearer $it") } ?: this

    private fun errorMessage(text: String, reason: String, code: Int): String {
        val fromBody = runCatching {
            (json.parseToJsonElement(text) as JsonObject)["error"]?.jsonPrimitive?.content
        }.getOrNull()
        return fromBody ?: reason.ifBlank { "HTTP $code" }
    }

    companion object {
        private val JSON_TYPE = "application/json".toMediaType()
        private val EMPTY_BODY = ByteArray(0).toRequestBody(null)

        val defaultJson: Json = Json { ignoreUnknownKeys = true; explicitNulls = false }

        fun defaultHttpClient(): OkHttpClient = OkHttpClient.Builder()
            .connectTimeout(5, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .build()
    }
}
