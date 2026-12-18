package app.pixelpantry.tv

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import app.pixelpantry.tv.ui.nav.NavGraph
import app.pixelpantry.tv.ui.theme.PantryTheme

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val container = (application as PantryApp).container
        // Before the first onStart: the updater's installer follows which activity is in front (Android's
        // confirmation is started from it).
        container.appUpdater
        setContent {
            PantryTheme {
                NavGraph(container)
            }
        }
    }

    /**
     * Every return to the foreground looks for an update (and clears downloads a previous process left). onResume,
     * not onStart: the TV's "install unknown apps" screen is a side panel over the app, so coming back from it
     * resumes the activity without starting it again, and that return is what continues the update.
     */
    override fun onResume() {
        super.onResume()
        (application as PantryApp).container.appUpdater.onForeground()
    }
}
