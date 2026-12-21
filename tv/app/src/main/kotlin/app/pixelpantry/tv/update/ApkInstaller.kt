package app.pixelpantry.tv.update

import java.io.File

/** Android's package installer, behind a port (as the player is behind `PlayerPort`) so [AppUpdater] is tested without it. */
interface ApkInstaller {
    /** Android lets this app install packages. */
    fun canInstall(): Boolean

    /** Opens the system's "install unknown apps" screen for this app; false when the TV has none to open. */
    fun openPermissionSettings(): Boolean

    /** Hands [apk] to Android's installer and suspends until it reports. After a success the process is normally gone. */
    suspend fun install(apk: File): InstallResult
}

sealed interface InstallResult {
    data object Done : InstallResult

    /** The owner said no to Android's confirmation. */
    data object Declined : InstallResult

    /** [reason] is Android's own text; [failure] says when the TV can put it in plain words instead. */
    data class Failed(val reason: String, val failure: InstallFailure = InstallFailure.Other) : InstallResult
}

/** The install failures the TV explains in plain words; any other one shows Android's text. */
enum class InstallFailure {
    /** The update is signed with a different key than the installed app. */
    WrongKey,

    /** Not enough free space on the TV. */
    NoSpace,
    Other,
}
