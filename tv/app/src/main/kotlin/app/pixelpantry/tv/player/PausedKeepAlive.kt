package app.pixelpantry.tv.player

import kotlinx.coroutines.CancellationException

/**
 * Tells the server the TV is still here while the player is on screen and not playing, so the server's computer
 * does not go to sleep under a paused film. Playing needs none of this: the progress reports do it.
 * (Server contract: `server/docs/tv-client-notes.md`, "Keep-alive".)
 */
class PausedKeepAlive(
    private val clock: () -> Long, // ms, monotonic
    private val send: suspend () -> Unit, // ApiClient::ping
    private val intervalMs: Long = INTERVAL_MS,
    private val onError: (String) -> Unit = {},
) {
    /** When the count began: the start of this idle stretch or the last send; null while not idle on screen. */
    private var countFrom: Long? = null

    /**
     * Call regularly (the player's existing tick). Sends when [idleOnScreen] has been true for [intervalMs]
     * since it became true or since the last send. Any call with false starts the count again.
     * Never throws; a failed send is passed to [onError] and the next one is due an interval later.
     */
    suspend fun tick(idleOnScreen: Boolean) {
        if (!idleOnScreen) {
            countFrom = null
            return
        }
        val now = clock()
        val from = countFrom
        if (from == null) {
            countFrom = now
            return
        }
        if (now - from < intervalMs) return
        countFrom = now
        try {
            send()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            onError("Keep-alive ping failed: ${e.message}")
        }
    }

    companion object {
        const val INTERVAL_MS = 5 * 60_000L
    }
}
