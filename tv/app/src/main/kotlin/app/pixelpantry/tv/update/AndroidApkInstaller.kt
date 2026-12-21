package app.pixelpantry.tv.update

import android.app.Activity
import android.app.Application
import android.app.PendingIntent
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.util.Log
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.lang.ref.WeakReference

/**
 * [ApkInstaller] over Android's [PackageInstaller]: a session gets the APK and is committed; the outcome comes back
 * as a broadcast to [InstallStatusReceiver], which hands it to [onStatus]. Android's confirmation (and the
 * "install unknown apps" screen) is started from the activity in front, so it sits in the app's own task: HOME
 * and back to the app from the launcher shows it again instead of leaving the app on "Installing…" with nothing
 * left to answer. When no activity is in front (the download ended while the owner was elsewhere), the
 * confirmation waits for the app's next start.
 *
 * [install] runs on any thread; the receiver and the activity callbacks run on the main thread, which is where
 * activities are started.
 */
class AndroidApkInstaller(context: Context) : ApkInstaller {
    private val app = context.applicationContext
    private val packageInstaller: PackageInstaller get() = app.packageManager.packageInstaller

    private val lock = Any()

    /** The session [install] waits for and its outcome; completing it twice is a no-op, so it resumes once. */
    private var waiting: Pair<Int, CompletableDeferred<InstallResult>>? = null

    /** Android's confirmation for the session in [waiting], held until an activity of the app is in front. */
    private var confirmation: Intent? = null

    /** The started activity of this app, if any. */
    private var front: WeakReference<Activity>? = null

    init {
        (app as? Application)?.registerActivityLifecycleCallbacks(object : Application.ActivityLifecycleCallbacks {
            override fun onActivityStarted(activity: Activity) {
                val pending = synchronized(lock) {
                    front = WeakReference(activity)
                    confirmation.also { confirmation = null }
                }
                if (pending != null) startConfirmation(activity, pending)
            }

            override fun onActivityStopped(activity: Activity) {
                synchronized(lock) { if (front?.get() === activity) front = null }
            }

            override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {}
            override fun onActivityResumed(activity: Activity) {}
            override fun onActivityPaused(activity: Activity) {}
            override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) {}
            override fun onActivityDestroyed(activity: Activity) {}
        })
    }

    override fun canInstall(): Boolean = app.packageManager.canRequestPackageInstalls()

    /** Called from the dialog's button (main thread). */
    override fun openPermissionSettings(): Boolean {
        val intent = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${app.packageName}"))
        return try {
            startFromFront(intent)
            true
        } catch (e: ActivityNotFoundException) {
            false
        } catch (e: SecurityException) {
            false
        }
    }

    override suspend fun install(apk: File): InstallResult {
        val result = CompletableDeferred<InstallResult>()
        var sessionId = -1
        try {
            withContext(Dispatchers.IO) {
                // A session left by a flow that never finished (the process died in it) only holds space.
                packageInstaller.mySessions.forEach { runCatching { packageInstaller.abandonSession(it.sessionId) } }
                val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL)
                params.setAppPackageName(app.packageName)
                params.setSize(apk.length())
                // Set inside the block: a cancellation as it returns still finds (and abandons) the session.
                sessionId = packageInstaller.createSession(params)
            }
            synchronized(lock) { waiting = sessionId to result }
            withContext(Dispatchers.IO) {
                packageInstaller.openSession(sessionId).use { session ->
                    session.openWrite("base.apk", 0, apk.length()).use { out ->
                        apk.inputStream().use { it.copyTo(out) }
                        session.fsync(out)
                    }
                    session.commit(statusSender(sessionId))
                }
            }
            return result.await()
        } catch (e: Throwable) {
            // Cancelled (BACK on "Installing…"), or the session could not be written: Android must not keep (or still
            // ask about) it. Abandoning a session that is already committed or gone throws; that is fine. A status
            // that still arrives finds no waiter in onStatus and is ignored.
            if (sessionId >= 0) runCatching { packageInstaller.abandonSession(sessionId) }
            throw e
        } finally {
            synchronized(lock) {
                if (waiting?.first == sessionId) {
                    waiting = null
                    confirmation = null
                }
            }
        }
    }

    /** From [InstallStatusReceiver], on the main thread. */
    fun onStatus(intent: Intent) {
        val sessionId = intent.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, -1)
        val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
        val deferred = synchronized(lock) { waiting?.takeIf { it.first == sessionId }?.second }
        if (deferred == null) {
            // A session nobody waits for any more (cancelled, or from before a restart): let it go.
            Log.w(TAG, "Install status $status for session $sessionId that no flow waits for")
            runCatching { packageInstaller.abandonSession(sessionId) }
            return
        }
        when (status) {
            PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                val confirm = confirmIntent(intent) ?: run {
                    deferred.complete(InstallResult.Failed("status $status"))
                    return
                }
                val activity = synchronized(lock) {
                    front?.get().also { if (it == null) confirmation = confirm }
                }
                if (activity != null) startConfirmation(activity, confirm)
            }
            PackageInstaller.STATUS_SUCCESS -> deferred.complete(InstallResult.Done)
            PackageInstaller.STATUS_FAILURE_ABORTED -> deferred.complete(InstallResult.Declined)
            else -> {
                val message = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE)
                deferred.complete(InstallResult.Failed(message?.takeIf { it.isNotBlank() } ?: "status $status", installFailureOf(status)))
            }
        }
    }

    private fun startConfirmation(activity: Activity, confirm: Intent) {
        try {
            activity.startActivity(confirm)
        } catch (e: Exception) {
            Log.w(TAG, "Could not show Android's install confirmation", e)
            synchronized(lock) { waiting?.second }?.complete(InstallResult.Failed(e.message ?: e.toString()))
        }
    }

    /** In the front activity's task when there is one, else in a new task. */
    private fun startFromFront(intent: Intent) {
        val activity = synchronized(lock) { front?.get() }
        if (activity != null) activity.startActivity(intent) else app.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }

    private fun statusSender(sessionId: Int) = PendingIntent.getBroadcast(
        app,
        sessionId,
        Intent(app, InstallStatusReceiver::class.java),
        // Mutable: the installer adds the status extras to it.
        PendingIntent.FLAG_UPDATE_CURRENT or (if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0),
    ).intentSender

    @Suppress("DEPRECATION")
    private fun confirmIntent(intent: Intent): Intent? =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
        } else {
            intent.getParcelableExtra(Intent.EXTRA_INTENT)
        }

    private companion object {
        const val TAG = "PixelPantry"
    }
}

/** Android's installer status as one of the failures the TV puts in plain words (a pure function, for the tests). */
internal fun installFailureOf(status: Int): InstallFailure = when (status) {
    // A different signing key on an update (INSTALL_FAILED_UPDATE_INCOMPATIBLE) is reported as a conflict with the
    // installed package. STATUS_FAILURE_INCOMPATIBLE is an SDK level or CPU ABI the TV lacks: Android's own text.
    PackageInstaller.STATUS_FAILURE_CONFLICT -> InstallFailure.WrongKey
    PackageInstaller.STATUS_FAILURE_STORAGE -> InstallFailure.NoSpace
    else -> InstallFailure.Other
}
