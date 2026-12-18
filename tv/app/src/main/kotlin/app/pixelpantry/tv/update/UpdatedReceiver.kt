package app.pixelpantry.tv.update

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import app.pixelpantry.tv.MainActivity

/**
 * The app was just replaced by an update: try to bring it back. Android blocks activity starts from the background
 * on most versions; then the owner is left on the launcher with the updated app, which the design accepts.
 */
class UpdatedReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_MY_PACKAGE_REPLACED) return
        try {
            context.startActivity(Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (e: Exception) {
            Log.w("PixelPantry", "Could not reopen the app after the update", e)
        }
    }
}
