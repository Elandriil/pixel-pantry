package app.pixelpantry.tv.update

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import app.pixelpantry.tv.PantryApp

/** Android's installer reporting on a session [AndroidApkInstaller] committed (not exported: only that PendingIntent reaches it). */
class InstallStatusReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        (context.applicationContext as PantryApp).container.apkInstaller.onStatus(intent)
    }
}
