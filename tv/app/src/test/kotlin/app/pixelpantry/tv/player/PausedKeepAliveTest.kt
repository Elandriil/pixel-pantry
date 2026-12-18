package app.pixelpantry.tv.player

import app.pixelpantry.tv.api.ApiException
import app.pixelpantry.tv.player.PausedKeepAlive.Companion.INTERVAL_MS
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.fail
import org.junit.Test

class PausedKeepAliveTest {
    private var now = 0L
    private var sends = 0
    private var failWith: Exception? = null
    private val errors = mutableListOf<String>()

    private val keepAlive = PausedKeepAlive(
        clock = { now },
        send = {
            sends++
            failWith?.let { throw it }
        },
        onError = { errors += it },
    )

    private suspend fun tickAt(t: Long, idleOnScreen: Boolean = true) {
        now = t
        keepAlive.tick(idleOnScreen)
    }

    @Test fun nothingIsSentBeforeTheIntervalHasPassed() = runTest {
        tickAt(0)
        tickAt(INTERVAL_MS - 1)
        assertEquals(0, sends)
    }

    @Test fun sendsOnceTheIntervalHasPassedAndThenEveryInterval() = runTest {
        tickAt(0)
        tickAt(INTERVAL_MS)
        assertEquals(1, sends)
        tickAt(2 * INTERVAL_MS - 1)
        assertEquals(1, sends)
        tickAt(2 * INTERVAL_MS)
        assertEquals(2, sends)
    }

    @Test fun playingStartsTheCountAgain() = runTest {
        tickAt(0)
        tickAt(4 * MINUTE, idleOnScreen = false)
        tickAt(4 * MINUTE + 1)
        tickAt(8 * MINUTE)
        assertEquals(0, sends)
        tickAt(9 * MINUTE + 1)
        assertEquals(1, sends)
    }

    @Test fun aFailedSendIsReportedAndTheNextIsDueAnIntervalLater() = runTest {
        failWith = ApiException(404, "Not found")
        tickAt(0)
        tickAt(INTERVAL_MS) // throws inside, nothing escapes
        assertEquals(1, sends)
        assertEquals(1, errors.size)
        tickAt(INTERVAL_MS + 1)
        tickAt(2 * INTERVAL_MS - 1)
        assertEquals("no retry before another interval", 1, sends)
        tickAt(2 * INTERVAL_MS)
        assertEquals(2, sends)
    }

    @Test fun cancellationIsNotSwallowed() = runTest {
        failWith = CancellationException("left the player")
        tickAt(0)
        try {
            tickAt(INTERVAL_MS)
            fail("expected CancellationException")
        } catch (e: CancellationException) {
            assertEquals("left the player", e.message)
        }
        assertEquals(0, errors.size)
    }

    private companion object {
        const val MINUTE = 60_000L
    }
}
