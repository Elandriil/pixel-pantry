import org.jetbrains.kotlin.gradle.dsl.JvmTarget
import java.util.Properties

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.serialization)
}

// versionCode = number of commits that touch tv/ (Android only installs an update with a higher one);
// versionName follows it. -PpantryVersionCode=N overrides the number. No git, or a source archive: 1 / 0.1.0-dev.
val gitCommitCount: Int? = runCatching {
    val result = providers.exec {
        commandLine("git", "rev-list", "--count", "HEAD", "--", ".")
        workingDir = rootDir
        isIgnoreExitValue = true
    }
    result.standardOutput.asText.get().trim().toIntOrNull()
}.getOrNull()
val pantryVersionCode: Int? = (findProperty("pantryVersionCode") as String?)?.toIntOrNull() ?: gitCommitCount

// Release signing: tv/keystore.properties (not committed). Without the file the release build uses the debug key, so
// a clone without the key still builds. With the file, all four keys must have a value: a missing one fails the build
// rather than quietly giving a debug-signed APK. Only key names are ever printed, never values.
val keystoreFile = rootProject.file("keystore.properties")
val keystoreProps = Properties().apply {
    if (keystoreFile.exists()) keystoreFile.inputStream().use { load(it) }
}
val hasReleaseKey = keystoreFile.exists()
if (hasReleaseKey) {
    val missing = listOf("storeFile", "storePassword", "keyAlias", "keyPassword")
        .filter { keystoreProps.getProperty(it).isNullOrBlank() }
    if (missing.isNotEmpty()) {
        throw GradleException("tv/keystore.properties has no value for ${missing.joinToString(", ")} (all four of storeFile, storePassword, keyAlias, keyPassword are needed)")
    }
} else {
    logger.warn("WARNING: tv/keystore.properties not found, release APK is signed with the DEBUG key")
}

android {
    namespace = "app.pixelpantry.tv"
    // 35 is required by Media3 1.5.1 (compile-time only); runtime behaviour stays at targetSdk 34.
    compileSdk = 35

    defaultConfig {
        applicationId = "app.pixelpantry.tv"
        minSdk = 28
        targetSdk = 34
        versionCode = pantryVersionCode ?: 1
        versionName = if (pantryVersionCode != null) "0.1.$pantryVersionCode" else "0.1.0-dev"
    }

    signingConfigs {
        if (hasReleaseKey) {
            create("pantryRelease") {
                storeFile = file(keystoreProps.getProperty("storeFile"))
                storePassword = keystoreProps.getProperty("storePassword")
                keyAlias = keystoreProps.getProperty("keyAlias")
                keyPassword = keystoreProps.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        release {
            // Sideload build for the TV: not minified, signed with the release key (see README, "Versions and signing").
            isMinifyEnabled = false
            signingConfig = signingConfigs.getByName(if (hasReleaseKey) "pantryRelease" else "debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    testOptions {
        unitTests.isReturnDefaultValues = true
    }

    packaging {
        resources.excludes += "/META-INF/{AL2.0,LGPL2.1}"
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
    }
}

dependencies {
    val composeBom = platform(libs.androidx.compose.bom)
    implementation(composeBom)
    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.compose.ui.graphics)
    implementation(libs.androidx.compose.ui.tooling.preview)
    implementation(libs.androidx.compose.foundation)
    implementation(libs.androidx.tv.material)
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.lifecycle.viewmodel.compose)
    implementation(libs.androidx.lifecycle.runtime.compose)
    implementation(libs.androidx.navigation.compose)
    implementation(libs.androidx.media3.exoplayer)
    implementation(libs.androidx.media3.ui)
    implementation(libs.androidx.media3.datasource.okhttp)
    implementation(libs.androidx.datastore.preferences)
    implementation(libs.coil.compose)
    implementation(libs.okhttp)
    implementation(libs.kotlinx.serialization.json)
    implementation(libs.kotlinx.coroutines.android)
    debugImplementation(libs.androidx.compose.ui.tooling)

    testImplementation(libs.junit)
    testImplementation(libs.kotlinx.coroutines.test)
    testImplementation(libs.okhttp.mockwebserver)
    testImplementation(libs.turbine)
}
