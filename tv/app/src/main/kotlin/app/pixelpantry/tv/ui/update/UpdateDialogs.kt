package app.pixelpantry.tv.ui.update

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.tv.material3.MaterialTheme
import androidx.tv.material3.Surface
import androidx.tv.material3.SurfaceDefaults
import androidx.tv.material3.Text
import app.pixelpantry.tv.R
import app.pixelpantry.tv.ui.components.ConfirmDialog
import app.pixelpantry.tv.ui.components.FocusableButton
import app.pixelpantry.tv.ui.components.MenuArmGate
import app.pixelpantry.tv.ui.components.menuArmGate
import app.pixelpantry.tv.ui.nav.Routes
import app.pixelpantry.tv.update.AppUpdater
import app.pixelpantry.tv.update.AppUpdater.Step

/**
 * The update's dialogs over the page at [route] (design: "TV app"). Everything is drawn from [AppUpdater.prompt]
 * and [AppUpdater.step], never from a button press: a cancelled download, for one, only closes once it has stopped.
 * - The offer: on Home only, when no flow runs. BACK is "Later".
 * - The flow (permission, download, install): on every page but the player and the connect/pairing screen. A flow
 *   starts only from Home or Settings and its dialog holds the focus, so those two exclusions are a guard.
 */
@Composable
fun UpdateDialogs(updater: AppUpdater, route: String?) {
    val prompt by updater.prompt.collectAsStateWithLifecycle()
    val step by updater.step.collectAsStateWithLifecycle()
    when (val s = step) {
        Step.Idle -> {
            val offer = prompt
            if (route == Routes.HOME && offer != null) {
                ConfirmDialog(
                    title = stringResource(R.string.update_title),
                    body = stringResource(R.string.update_versions, updater.installed.versionName, offer.versionName),
                    confirmLabel = stringResource(R.string.update_update),
                    onConfirm = updater::update,
                    onCancel = updater::later,
                    cancelLabel = stringResource(R.string.update_later),
                    focusConfirm = true,
                )
            }
        }
        else -> if (route != null && route != Routes.PLAYER && route != Routes.CONNECT) FlowDialog(s, updater)
    }
}

@Composable
private fun FlowDialog(step: Step, updater: AppUpdater) {
    when (step) {
        is Step.NeedsPermission -> if (!step.manual) {
            ConfirmDialog(
                title = stringResource(R.string.update_permission_title),
                body = stringResource(R.string.update_permission_body),
                confirmLabel = stringResource(R.string.update_permission_open),
                onConfirm = updater::openPermissionSettings,
                onCancel = updater::cancel,
                focusConfirm = true,
            )
        } else {
            MessageDialog(
                title = stringResource(R.string.update_permission_title),
                body = stringResource(R.string.update_permission_manual),
                button = stringResource(R.string.dialog_cancel),
                onBack = updater::cancel,
            )
        }
        is Step.Downloading -> MessageDialog(title = stringResource(R.string.update_downloading, step.percent), onBack = updater::cancel)
        Step.Installing -> MessageDialog(title = stringResource(R.string.update_installing), onBack = null)
        Step.Idle -> {}
    }
}

/**
 * A dialog with a message and at most one button, which does what BACK does ([onBack]; null: BACK does nothing,
 * as while Android's installer has the file). Framed like [ConfirmDialog].
 */
@Composable
private fun MessageDialog(title: String, onBack: (() -> Unit)?, body: String? = null, button: String? = null) {
    val buttonFocus = remember { FocusRequester() }
    val gate = remember { MenuArmGate() }
    Dialog(
        onDismissRequest = { onBack?.invoke() },
        properties = DialogProperties(dismissOnBackPress = onBack != null, dismissOnClickOutside = false, usePlatformDefaultWidth = false),
    ) {
        Box(Modifier.fillMaxSize().menuArmGate(gate), contentAlignment = Alignment.Center) {
            Surface(
                modifier = Modifier.widthIn(max = 640.dp),
                shape = RoundedCornerShape(16.dp),
                colors = SurfaceDefaults.colors(containerColor = MaterialTheme.colorScheme.surface),
            ) {
                Column(Modifier.padding(32.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
                    Text(title, style = MaterialTheme.typography.headlineSmall, color = MaterialTheme.colorScheme.onSurface)
                    if (body != null) {
                        Text(body, style = MaterialTheme.typography.bodyLarge, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    if (button != null && onBack != null) {
                        Row(Modifier.padding(top = 8.dp)) { FocusableButton(button, onBack, focusRequester = buttonFocus) }
                    }
                }
            }
        }
    }
    if (button != null && onBack != null) LaunchedEffect(Unit) { runCatching { buttonFocus.requestFocus() } }
}
