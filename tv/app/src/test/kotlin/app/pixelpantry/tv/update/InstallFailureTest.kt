package app.pixelpantry.tv.update

import android.content.pm.PackageInstaller
import org.junit.Assert.assertEquals
import org.junit.Test

class InstallFailureTest {
    @Test fun androidsStatusCodesMapToWhatTheTvCanSayInPlainWords() {
        assertEquals(InstallFailure.WrongKey, installFailureOf(PackageInstaller.STATUS_FAILURE_CONFLICT))
        assertEquals(InstallFailure.NoSpace, installFailureOf(PackageInstaller.STATUS_FAILURE_STORAGE))
        for (status in listOf(
            PackageInstaller.STATUS_FAILURE,
            PackageInstaller.STATUS_FAILURE_BLOCKED,
            // An SDK level or CPU ABI the TV does not support: nothing to do with the key.
            PackageInstaller.STATUS_FAILURE_INCOMPATIBLE,
            PackageInstaller.STATUS_FAILURE_INVALID,
            -1,
        )) {
            assertEquals("status $status", InstallFailure.Other, installFailureOf(status))
        }
    }
}
