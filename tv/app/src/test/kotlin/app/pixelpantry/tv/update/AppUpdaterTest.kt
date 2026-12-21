package app.pixelpantry.tv.update

import app.pixelpantry.tv.api.ApiException
import app.pixelpantry.tv.api.AppInfo
import app.pixelpantry.tv.update.AppUpdater.Step
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.security.MessageDigest

/** The server's side of an update, in memory. */
private class FakeSource : UpdateSource {
    var info: AppInfo? = null
    /** Thrown by [appInfo] instead of answering. */
    var checkFailure: Exception? = null
    var downloads = 0
    var body: ByteArray = ByteArray(1000) { (it * 7).toByte() }
    /** Throw `ApiException(0, "Cannot reach x")` after writing half of [body]. */
    var failAfter = false
    /** When set, a download waits on it after writing (and reporting) the first half. */
    var gate: CompletableDeferred<Unit>? = null

    override suspend fun appInfo(): AppInfo? {
        checkFailure?.let { throw it }
        return info
    }

    override suspend fun download(url: String, dest: File, onProgress: (Long) -> Unit) {
        downloads++
        val half = body.size / 2
        dest.writeBytes(body.copyOfRange(0, half))
        onProgress(half.toLong())
        gate?.await()
        if (failAfter) throw ApiException(0, "Cannot reach x")
        dest.appendBytes(body.copyOfRange(half, body.size))
        onProgress(body.size.toLong())
    }
}

/** Android's installer: records what it was handed and answers [result]. */
private class FakeInstaller : ApkInstaller {
    var allowed = true
    var settingsScreen = true
    var settingsOpened = 0
    var installs = 0
    /** The bytes of each file handed over, read when it was handed over. */
    val installed = mutableListOf<ByteArray>()
    var result: InstallResult = InstallResult.Done
    /** When set, an install waits on it after recording the file. */
    var gate: CompletableDeferred<Unit>? = null
    /** Thrown by [install] (after recording the file) instead of answering. */
    var failure: Exception? = null
    /** Installs whose coroutine was cancelled while they waited (Android's answer never came). */
    var cancelledInstalls = 0

    override fun canInstall() = allowed

    override fun openPermissionSettings(): Boolean {
        settingsOpened++
        return settingsScreen
    }

    override suspend fun install(apk: File): InstallResult {
        installs++
        installed += apk.readBytes()
        try {
            gate?.await()
        } catch (e: CancellationException) {
            cancelledInstalls++
            throw e
        }
        failure?.let { throw it }
        return result
    }
}

@OptIn(ExperimentalCoroutinesApi::class)
class AppUpdaterTest {
    @get:Rule val tmp = TemporaryFolder()

    private val source = FakeSource()
    private val installer = FakeInstaller()
    private val toasts = mutableListOf<String>()
    /** What the updater logged: message and error. */
    private val logs = mutableListOf<Pair<String, Throwable>>()
    private var now = 5_000_000L
    private val strings = AppUpdater.Strings(
        downloadFailed = { "Download failed: $it" },
        corrupt = "The download was damaged",
        installFailed = { "Install failed: $it" },
        cancelled = "Update cancelled",
        wrongKey = "Signed with another key",
        noSpace = "No space",
    )
    private val dir by lazy { File(tmp.root, "update") }

    private fun TestScope.updater() = AppUpdater(
        source, installer, Installed(52, "0.1.52"), dir, clock = { now }, scope = backgroundScope,
        toast = { toasts += it }, strings = strings, log = { message, error -> logs += message to error },
    )

    private fun sha256(bytes: ByteArray) =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    /** What the server announces for [body] (by default the fake's body). */
    private fun info(versionCode: Int, body: ByteArray = source.body) =
        AppInfo(versionCode, "0.1.$versionCode", body.size.toLong(), sha256(body), "/api/app/apk")

    private fun dirFiles(): List<String> = dir.listFiles().orEmpty().map { it.name }

    /** Waits for a flow that [AppUpdater.update] (or onForeground) started to end. */
    private suspend fun AppUpdater.settled() = step.first { it == Step.Idle }

    /**
     * After a flow that ended without installing: [versionCode] stays available (Settings' "Update to …"), and the
     * next checks keep its dialog away for exactly [AppUpdater.SNOOZE_MS], as after "Later". Advances the clock.
     */
    private suspend fun AppUpdater.assertSnoozed(versionCode: Int = 57) {
        check()
        assertNull("no dialog right after the flow ended", prompt.value)
        assertEquals(versionCode, available.value?.versionCode)
        now += AppUpdater.SNOOZE_MS - 1
        check()
        assertNull(prompt.value)
        now += 1
        check()
        assertEquals(versionCode, prompt.value?.versionCode)
    }

    private suspend fun TestScope.offered(versionCode: Int = 57): AppUpdater {
        source.info = info(versionCode)
        return updater().also { it.check() }
    }

    @Test fun newerVersionIsOfferedAndPrompted() = runTest {
        val u = offered(57)
        assertEquals(57, u.available.value?.versionCode)
        assertEquals(u.available.value, u.prompt.value)
    }

    @Test fun sameOrOlderVersionIsNotOffered() = runTest {
        val u = offered(52)
        assertNull(u.available.value)
        assertNull(u.prompt.value)
        source.info = info(51)
        u.check()
        assertNull(u.available.value)
        assertNull(u.prompt.value)
    }

    @Test fun checkFailuresAreSilent() = runTest {
        val u = updater()
        for (failure in listOf(ApiException(0, "Cannot reach x"), ApiException(401, "Not paired"), ApiException(-1, "Unexpected response from x"))) {
            source.checkFailure = failure
            val logged = logs.size
            u.check()
            assertNull(u.available.value)
            assertNull(u.prompt.value)
            assertEquals("a failed check is logged once", logged + 1, logs.size)
            assertSame(failure, logs.last().second)
        }
        source.checkFailure = null
        source.info = null
        u.check()
        assertNull(u.available.value)
        assertNull(u.prompt.value)
        assertEquals("a server without an app is not a failure", 3, logs.size)
        assertEquals(emptyList<String>(), toasts)
    }

    @Test fun aFailedCheckKeepsTheLastOffer() = runTest {
        val u = offered(57)
        source.checkFailure = ApiException(0, "Cannot reach x")
        u.check()
        assertEquals(57, u.available.value?.versionCode)
        assertEquals(57, u.prompt.value?.versionCode)
    }

    @Test fun laterSnoozesThatVersionFor20Hours() = runTest {
        val u = offered(57)
        u.later()
        assertNull(u.prompt.value)
        u.check()
        assertNull(u.prompt.value)
        assertEquals(57, u.available.value?.versionCode)
        now += AppUpdater.SNOOZE_MS - 1
        u.check()
        assertNull(u.prompt.value)
        now += 1
        u.check()
        assertEquals(57, u.prompt.value?.versionCode)
    }

    @Test fun aNewerVersionEndsTheSnooze() = runTest {
        val u = offered(57)
        u.later()
        source.info = info(58)
        u.check()
        assertEquals(58, u.prompt.value?.versionCode)
    }

    @Test fun updateDownloadsVerifiesAndInstalls() = runTest {
        val u = offered(57)
        source.gate = CompletableDeferred()
        installer.gate = CompletableDeferred()
        u.update()
        assertNull("update() hides the prompt", u.prompt.value)
        u.step.first { it is Step.Downloading }
        source.gate!!.complete(Unit)
        u.step.first { it == Step.Installing }
        assertEquals(1, installer.installs)
        assertArrayEquals(source.body, installer.installed.single())
        installer.gate!!.complete(Unit)
        u.settled()
        assertEquals(emptyList<String>(), toasts)
        assertEquals(emptyList<String>(), dirFiles())
    }

    @Test fun progressIsAPercentageOfTheAnnouncedSize() = runTest {
        val steps = mutableListOf<Step>()
        val u = offered(57)
        backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) { u.step.toList(steps) }
        source.gate = CompletableDeferred()
        u.update()
        assertEquals(Step.Downloading(50), u.step.first { it is Step.Downloading && it.percent > 0 })
        source.gate!!.complete(Unit)
        u.settled()

        // A server that sends more than it announced: the bar stops at 100 (and the size check fails the download).
        source.gate = null
        source.info = info(57).copy(size = source.body.size / 4L)
        u.check()
        u.update()
        u.settled()
        val percents = steps.filterIsInstance<Step.Downloading>().map { it.percent }
        assertTrue("percents: $percents", percents.isNotEmpty() && percents.all { it in 0..100 })
        assertTrue("percents: $percents", 100 in percents)
    }

    @Test fun hashMismatchIsAFailedDownload() = runTest {
        source.info = info(57).copy(sha256 = sha256(byteArrayOf(1, 2, 3)))
        val u = updater().also { it.check() }
        u.update()
        u.settled()
        assertEquals(listOf(strings.corrupt), toasts)
        assertEquals(0, installer.installs)
        assertEquals(emptyList<String>(), dirFiles())
        assertEquals(Step.Idle, u.step.value)
        assertEquals(57, u.available.value?.versionCode)
        u.assertSnoozed(57)
    }

    @Test fun sizeMismatchIsAFailedDownload() = runTest {
        source.info = info(57).copy(size = source.body.size + 1L)
        val u = updater().also { it.check() }
        u.update()
        u.settled()
        assertEquals(listOf(strings.corrupt), toasts)
        assertEquals(0, installer.installs)
        assertEquals(emptyList<String>(), dirFiles())
        assertEquals(Step.Idle, u.step.value)
        assertEquals(57, u.available.value?.versionCode)
        u.assertSnoozed(57)
    }

    @Test fun downloadErrorToastsAndLeavesNoFile() = runTest {
        val u = offered(57)
        source.failAfter = true
        u.update()
        u.settled()
        assertEquals(listOf(strings.downloadFailed("Cannot reach x")), toasts)
        assertEquals(emptyList<String>(), dirFiles())
        assertEquals(0, installer.installs)
        u.assertSnoozed(57)

        source.failAfter = false
        u.update()
        u.settled()
        assertEquals(1, installer.installs)
        assertArrayEquals(source.body, installer.installed.single())
        assertEquals(1, toasts.size)
    }

    @Test fun updateWhileRunningDoesNothing() = runTest {
        val u = offered(57)
        u.update()
        u.update()
        u.settled()
        assertEquals(1, source.downloads)
        assertEquals(1, installer.installs)
    }

    @Test fun missingPermissionAsksFirstAndContinuesOnForeground() = runTest {
        val u = offered(57)
        installer.allowed = false
        u.update()
        assertEquals(Step.NeedsPermission(manual = false), u.step.value)
        assertEquals(0, source.downloads)

        u.update() // pressed again (e.g. in Settings) while it asks: nothing new starts
        installer.settingsScreen = false
        u.openPermissionSettings()
        assertEquals(1, installer.settingsOpened)
        assertEquals(Step.NeedsPermission(manual = true), u.step.value)

        u.onForeground() // came back without allowing it: still asking
        assertEquals(Step.NeedsPermission(manual = true), u.step.value)

        installer.allowed = true
        u.onForeground()
        u.settled()
        assertEquals(1, source.downloads)
        assertEquals(1, installer.installs)
    }

    @Test fun cancelDuringDownloadStopsAndCleansUp() = runTest {
        val u = offered(57)
        source.gate = CompletableDeferred() // never completed: the download hangs halfway
        u.update()
        u.step.first { it is Step.Downloading && it.percent == 50 }
        assertEquals(listOf("pixel-pantry-57.apk"), dirFiles())
        u.cancel()
        u.settled()
        assertEquals(emptyList<String>(), dirFiles())
        assertEquals(emptyList<String>(), toasts)
        assertEquals(0, installer.installs)
        u.assertSnoozed(57)

        // From the permission question it is back to Idle at once.
        installer.allowed = false
        u.update()
        assertEquals(Step.NeedsPermission(manual = false), u.step.value)
        u.cancel()
        assertEquals(Step.Idle, u.step.value)
        installer.allowed = true
        u.onForeground()
        assertEquals("a cancelled question does not continue", Step.Idle, u.step.value)
        assertEquals(1, source.downloads)
        u.assertSnoozed(57)
    }

    /**
     * BACK on "Installing…": Android's confirmation went out of sight (e.g. under a second instance of the app), so
     * the flow is abandoned like a cancelled download: no toast, nothing left behind, snoozed, still in Settings.
     */
    @Test fun cancelDuringInstallingEndsTheFlow() = runTest {
        val u = offered(57)
        installer.gate = CompletableDeferred() // Android never answers
        u.update()
        u.step.first { it == Step.Installing }
        u.cancel()
        u.settled()
        assertEquals("the installer's wait was cancelled", 1, installer.cancelledInstalls)
        assertEquals(emptyList<String>(), dirFiles())
        assertEquals(emptyList<String>(), toasts)
        assertEquals(57, u.available.value?.versionCode)
        u.assertSnoozed(57)

        // The next try installs as usual.
        installer.gate = null
        u.update()
        u.settled()
        assertEquals(2, installer.installs)
        assertArrayEquals(source.body, installer.installed.last())
        assertEquals(1, installer.cancelledInstalls)
        assertEquals(emptyList<String>(), toasts)
        assertEquals(emptyList<String>(), dirFiles())
    }

    @Test fun declinedAndFailedInstallsToast() = runTest {
        val u = offered(57)
        installer.result = InstallResult.Declined
        u.update()
        u.settled()
        assertEquals(listOf(strings.cancelled), toasts)
        assertEquals(emptyList<String>(), dirFiles())
        u.assertSnoozed(57)

        installer.result = InstallResult.Failed("x")
        u.update()
        u.settled()
        assertEquals(listOf(strings.cancelled, strings.installFailed("x")), toasts)
        assertEquals(emptyList<String>(), dirFiles())
        assertEquals(Step.Idle, u.step.value)
        u.assertSnoozed(57)
    }

    @Test fun aWrongKeyOrNoSpaceSaysSoInPlainWords() = runTest {
        val u = offered(57)
        installer.result = InstallResult.Failed("INSTALL_FAILED_UPDATE_INCOMPATIBLE: signatures do not match", InstallFailure.WrongKey)
        u.update()
        u.settled()
        installer.result = InstallResult.Failed("INSTALL_FAILED_INSUFFICIENT_STORAGE", InstallFailure.NoSpace)
        u.update()
        u.settled()
        installer.result = InstallResult.Failed("something else", InstallFailure.Other)
        u.update()
        u.settled()
        assertEquals(listOf(strings.wrongKey, strings.noSpace, strings.installFailed("something else")), toasts)
        assertEquals(Step.Idle, u.step.value)
        assertEquals(emptyList<String>(), dirFiles())
        u.assertSnoozed(57)
    }

    @Test fun aNewerVersionAfterADeclinedInstallIsPromptedAtOnce() = runTest {
        val u = offered(57)
        installer.result = InstallResult.Declined
        u.update()
        u.settled()
        u.check()
        assertNull(u.prompt.value)
        source.info = info(58)
        u.check()
        assertEquals(58, u.prompt.value?.versionCode)
    }

    @Test fun anInstallerExceptionIsLoggedAndAFailedInstall() = runTest {
        val u = offered(57)
        val boom = IllegalStateException("session lost")
        installer.failure = boom
        u.update()
        u.settled()
        assertEquals(listOf(strings.installFailed("session lost")), toasts)
        assertEquals(1, logs.size)
        assertSame(boom, logs.single().second)
        assertEquals(Step.Idle, u.step.value)
        assertEquals(emptyList<String>(), dirFiles())
    }

    @Test fun staleDownloadsAreDeletedByACheck() = runTest {
        dir.mkdirs()
        File(dir, "pixel-pantry-50.apk").writeText("left over")
        val u = offered(57)
        assertEquals(emptyList<String>(), dirFiles())

        source.gate = CompletableDeferred()
        u.update()
        u.step.first { it is Step.Downloading && it.percent == 50 }
        u.check()
        assertEquals(listOf("pixel-pantry-57.apk"), dirFiles())
        assertNull("no dialog over a running update", u.prompt.value)
        source.gate!!.complete(Unit)
        u.settled()
        assertEquals(1, installer.installs)
        assertArrayEquals(source.body, installer.installed.single())
        assertFalse(File(dir, "pixel-pantry-57.apk").exists())
    }
}
