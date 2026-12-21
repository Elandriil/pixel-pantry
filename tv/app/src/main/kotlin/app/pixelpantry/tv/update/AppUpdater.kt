package app.pixelpantry.tv.update

import app.pixelpantry.tv.api.AppInfo
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.io.IOException
import java.security.MessageDigest

/** Where updates come from: the paired server (`ApiClient`). */
interface UpdateSource {
    /** null when the server carries no app (404). Throws ApiException otherwise. */
    suspend fun appInfo(): AppInfo?

    /** Writes the body of the server-relative [url] to [dest], calling [onProgress] with the bytes written so far. Throws ApiException. */
    suspend fun download(url: String, dest: File, onProgress: (Long) -> Unit)
}

data class Installed(val versionCode: Int, val versionName: String)

/**
 * The TV app updating itself from the server (design: `docs/superpowers/specs/2026-12-18-app-self-update-and-keep-awake-design.md`,
 * "TV app"). Nothing here blocks or throws into the app: a failed check is silent, a failed update is a toast, and
 * every way out of the flow (done, failed, declined, cancelled) ends in [Step.Idle] with [dir] empty. A flow that
 * ends without an installed app snoozes that version as [later] does (the dialog would otherwise come straight back
 * on the next [check], e.g. when declining Android's confirmation brings the app to the foreground); [available]
 * stays set, so Settings still offers the update.
 *
 * One flow at a time: [update] starts one only from [Step.Idle], and [step] leaves Idle before it returns, so a
 * second press (the dialog's or Settings') is ignored. [step] is back at Idle only once the flow's coroutine has
 * ended, so after [cancel] it can stay at Downloading for the moment the transfer takes to stop.
 */
class AppUpdater(
    private val source: UpdateSource,
    private val installer: ApkInstaller,
    val installed: Installed,
    private val dir: File, // <cacheDir>/update
    private val clock: () -> Long, // ms, monotonic
    private val scope: CoroutineScope,
    private val toast: (String) -> Unit,
    private val strings: Strings,
    /** A failed check, or an installer that threw: for logcat, never shown. */
    private val log: (message: String, error: Throwable) -> Unit = { _, _ -> },
) {
    data class Strings(
        val downloadFailed: (reason: String) -> String,
        val corrupt: String,
        val installFailed: (reason: String) -> String,
        val cancelled: String,
        val wrongKey: String,
        val noSpace: String,
    )

    sealed interface Step {
        data object Idle : Step
        data class NeedsPermission(val manual: Boolean) : Step // manual: no settings screen could be opened
        data class Downloading(val percent: Int) : Step
        data object Installing : Step
    }

    private val _available = MutableStateFlow<AppInfo?>(null)
    private val _prompt = MutableStateFlow<AppInfo?>(null)
    private val _step = MutableStateFlow<Step>(Step.Idle)

    /** The server's app when its versionCode > installed.versionCode. */
    val available: StateFlow<AppInfo?> = _available.asStateFlow()

    /** What the Home dialog shows; null = no dialog. */
    val prompt: StateFlow<AppInfo?> = _prompt.asStateFlow()

    val step: StateFlow<Step> = _step.asStateFlow()

    /** Orders [step] changes, [flow], [asking] and the clean-up of [dir] against each other (callers are on any thread). */
    private val lock = Any()

    /** The running download, check and install; set while [step] is Downloading or Installing. */
    private var flow: Job? = null

    /** The app the permission question is for, while [step] is NeedsPermission. */
    private var asking: AppInfo? = null

    /** The versionCode "Later" was pressed for (or an update of it ended without installing), and when. In memory only: a new process asks again. */
    private var snoozed: Pair<Int, Long>? = null

    /** Never throws, never toasts (a failure goes to [log]). Clears stale downloads first when no flow is running. */
    suspend fun check() {
        synchronized(lock) {
            if (_step.value == Step.Idle) dir.listFiles()?.forEach { it.deleteRecursively() }
        }
        val info = try {
            source.appInfo()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            // Unreachable, not paired, an unparsable answer: the last offer stands. (No app at all is a null answer.)
            log("Update check failed: ${e.message}", e)
            return
        }
        _available.value = info?.takeIf { it.versionCode > installed.versionCode }
        updatePrompt()
    }

    /** Launches [check]; continues a NeedsPermission flow once [ApkInstaller.canInstall] is true. */
    fun onForeground() {
        scope.launch { check() }
        synchronized(lock) {
            val target = asking
            if (_step.value is Step.NeedsPermission && target != null && installer.canInstall()) start(target)
        }
    }

    /** Hides the prompt and snoozes that versionCode for [SNOOZE_MS]. */
    fun later() {
        synchronized(lock) {
            val offer = _prompt.value ?: _available.value ?: return
            snooze(offer.versionCode)
        }
        updatePrompt()
    }

    /** Starts the flow for [available]; ignored unless [step] is Idle. */
    fun update() {
        synchronized(lock) {
            if (_step.value != Step.Idle) return
            val target = _available.value ?: return
            _prompt.value = null
            if (installer.canInstall()) {
                start(target)
            } else {
                asking = target
                _step.value = Step.NeedsPermission(manual = false)
            }
        }
    }

    fun openPermissionSettings() {
        if (_step.value !is Step.NeedsPermission) return
        if (installer.openPermissionSettings()) return
        synchronized(lock) {
            if (_step.value is Step.NeedsPermission) _step.value = Step.NeedsPermission(manual = true)
        }
    }

    /**
     * From NeedsPermission, Downloading or Installing back to Idle, without a toast. Installing: only reachable while
     * the app's own dialog is in front, i.e. Android's confirmation went out of sight (it would take BACK itself);
     * the installer abandons its session, so the flow cannot wedge on an answer that never comes.
     */
    fun cancel() {
        synchronized(lock) {
            when (_step.value) {
                is Step.NeedsPermission -> {
                    asking?.let { snooze(it.versionCode) }
                    asking = null
                    _step.value = Step.Idle
                }
                is Step.Downloading, Step.Installing -> flow?.cancel() // Idle when the coroutine has ended (see start)
                Step.Idle -> {}
            }
        }
    }

    /** `prompt` is [available] unless that version was snoozed less than [SNOOZE_MS] ago, and never over a running flow. */
    private fun updatePrompt() {
        synchronized(lock) {
            val offer = _available.value
            val snooze = snoozed
            _prompt.value = when {
                offer == null || _step.value != Step.Idle -> null
                snooze != null && snooze.first == offer.versionCode && clock() - snooze.second < SNOOZE_MS -> null
                else -> offer
            }
        }
    }

    /** Called with [lock] held: the prompt for [versionCode] stays away for [SNOOZE_MS] from now. */
    private fun snooze(versionCode: Int) {
        snoozed = versionCode to clock()
    }

    /** Called with [lock] held, from Idle or NeedsPermission. */
    private fun start(target: AppInfo) {
        asking = null
        _step.value = Step.Downloading(0)
        val apk = File(dir, "pixel-pantry-${target.versionCode}.apk")
        var installedIt = false // written by the job, read after it completed
        val job = scope.launch { installedIt = fetchAndInstall(target, apk) }
        flow = job
        // Also runs when the job is cancelled before it started, so no way out skips the clean-up or the snooze.
        job.invokeOnCompletion {
            apk.delete()
            synchronized(lock) {
                if (!installedIt) snooze(target.versionCode)
                if (flow === job) {
                    flow = null
                    _step.value = Step.Idle
                }
            }
        }
    }

    /** True when Android's installer reported [InstallResult.Done]. */
    private suspend fun fetchAndInstall(target: AppInfo, apk: File): Boolean {
        try {
            dir.mkdirs()
            source.download(target.url, apk) { written ->
                _step.update { if (it is Step.Downloading) Step.Downloading(percent(written, target.size)) else it }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            currentCoroutineContext().ensureActive() // a cancelled transfer is not a failed one
            toast(strings.downloadFailed(e.message ?: e.toString()))
            return false
        }
        if (!withContext(Dispatchers.IO) { intact(apk, target) }) {
            toast(strings.corrupt)
            return false
        }
        val context = currentCoroutineContext()
        synchronized(lock) {
            context.ensureActive() // cancel() came first: the installer never sees the file
            _step.value = Step.Installing
        }
        val result = try {
            installer.install(apk)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            log("Installing ${target.versionName} failed: ${e.message}", e)
            InstallResult.Failed(e.message ?: e.toString())
        }
        when (result) {
            InstallResult.Done -> {}
            InstallResult.Declined -> toast(strings.cancelled)
            is InstallResult.Failed -> toast(
                when (result.failure) {
                    InstallFailure.WrongKey -> strings.wrongKey
                    InstallFailure.NoSpace -> strings.noSpace
                    InstallFailure.Other -> strings.installFailed(result.reason)
                },
            )
        }
        return result == InstallResult.Done
    }

    /** Size, then SHA-256 against what the server announced: guards against truncated files (the signature guards the rest). */
    private fun intact(apk: File, target: AppInfo): Boolean = try {
        apk.length() == target.size && sha256(apk).equals(target.sha256, ignoreCase = true)
    } catch (e: IOException) {
        false
    }

    private fun sha256(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buffer = ByteArray(64 * 1024)
            while (true) {
                val n = input.read(buffer)
                if (n < 0) break
                digest.update(buffer, 0, n)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    private fun percent(written: Long, size: Long): Int =
        if (size <= 0) 0 else (written * 100 / size).coerceIn(0, 100).toInt()

    companion object {
        const val SNOOZE_MS = 20 * 60 * 60_000L
    }
}
