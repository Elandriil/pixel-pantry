# Pixel Pantry — Android TV app

Kotlin + Compose for TV client for the Pixel Pantry server (`../server`).
Package / application id: `app.pixelpantry.tv`.

On first connection the app asks for the 6-digit TV code shown on the server's admin page (Home, "Connect a TV";
the API calls it the pairing PIN); the token it
receives is stored (DataStore) together with the server's id and sent as `Authorization: Bearer` on every
request, including images and the video stream (an OkHttp interceptor). Only the paired server is adopted
automatically; a typed address of another server leads to its
code screen. A typed address is `host:port` with no `http://` (e.g. `192.168.1.20:8765`).

## Environment

```sh
export JAVA_HOME=/opt/homebrew/opt/openjdk@17
export PATH="$JAVA_HOME/bin:$PATH"
export ANDROID_HOME="$HOME/Library/Android/sdk"
```

`local.properties` (not committed) must contain `sdk.dir=/Users/<you>/Library/Android/sdk`.

SDK packages: `platform-tools`, `platforms;android-34`, `platforms;android-35`
(compileSdk 35 is required by Media3 1.5.1; targetSdk stays 34; minSdk is 28, so the TV needs Android 9 or
newer), `build-tools;34.0.0`,
`emulator`, `system-images;android-34;android-tv;arm64-v8a`.

## Build and test

```sh
./gradlew :app:testDebugUnitTest   # unit tests
./gradlew :app:assembleDebug       # app/build/outputs/apk/debug/app-debug.apk
./gradlew :app:assembleRelease     # app/build/outputs/apk/release/app-release.apk (sideload build, see below)
```

### Versions and signing

`versionCode` is the number of commits that touch `tv/` (`git rev-list --count HEAD -- .`, run in `tv/`) and
`versionName` is `0.1.<versionCode>`, so every commit that changes the app makes the next build an update Android
accepts. Uncommitted work keeps the number of the last commit. Without git (a source archive) the build uses
`1` / `0.1.0-dev`. `-PpantryVersionCode=101` overrides the number (the name follows: `0.1.101`). Because the
number is a commit count, squashing or rebasing commits that touch `tv/` after a build is installed makes it fall,
and the TV then never offers the update.

The release build is not minified and is signed with its own key: the keystore is `~/.pixel-pantry/tv-release.jks`
(alias `pixelpantry`), and `tv/keystore.properties` (`storeFile`, `storePassword`, `keyAlias`, `keyPassword`)
points the build at it. Neither file is committed. Without `keystore.properties` the build still works but warns
and signs with the debug key. With it, all four keys need a value: when one is absent or blank every Gradle command
in `tv/` fails, naming the missing key, including the unit tests and the debug build (the check runs when the
project is configured, not only for a release). A complete file whose `storeFile` points nowhere fails only when a
release is signed.

**Back up both the keystore and `keystore.properties`** (a password manager or an encrypted drive). Android only
updates an app that is signed with the same key, so if they are lost the next build cannot replace the app on the
TV: you uninstall it, install the new build over ADB and pair with the server again. To build on another machine,
copy both from the backup to the same places (`~/.pixel-pantry/tv-release.jks` and `tv/keystore.properties`; if the
keystore is elsewhere, change `storeFile` to match).

A debug build is signed with the debug key, so it no longer installs over the release-signed app on the TV
(`adb install -r` fails with a signature mismatch); uninstall first, or use the emulator for debug builds.

### Updating through the server

The server's exe carries the release APK. To ship a change to the TV: commit it (that raises `versionCode`), run
`bash scripts/package-win.sh` in `../server` (it builds the release APK first and compiles it into the exe), publish
or copy the new `PixelPantry.exe` to the PC and replace the old one. The TV compares versions when the app comes to
the foreground, after connecting and when Settings opens, and offers "Update available" on Home; "Update to
<version>" stays in Settings. Android confirms the install itself (on the Android TV 14 emulator Cancel is focused:
LEFT, then OK) and afterwards shows the TV's home screen; open the app from there. Address and pairing survive.
"Later", BACK or a failed attempt keeps the dialog away for 20 hours or until the app is started afresh; the Settings
row stays. The first time, Android asks to allow Pixel Pantry to install apps; on some Android versions the app is
closed when that is granted, so open it again and choose "Update" once more. A failure is shown as a toast:
"Update failed: the download was incomplete. Try again.", "… not enough free space on this TV …", or "… signed with
a different key than the app on this TV …" (the case below).

The one time this does not work is when the signing key changed (the first release-signed build replacing a
debug-signed or older app): `adb uninstall app.pixelpantry.tv`, then
`adb install <path to the release APK, e.g. ../server/dist/cache/tv-app/tv-app.apk>`, then enter the TV code again.

## Emulator

One-time AVD creation (run the avdmanager that lives inside the SDK so it finds the system image):

```sh
$ANDROID_HOME/cmdline-tools/latest/bin/avdmanager create avd -n pantry_tv \
  -k "system-images;android-34;android-tv;arm64-v8a" -d tv_1080p --force
```

Start, install, launch, screenshot:

```sh
$ANDROID_HOME/emulator/emulator -avd pantry_tv -no-snapshot -no-audio -no-boot-anim -gpu swiftshader_indirect &
adb wait-for-device
until [ "$(adb shell getprop sys.boot_completed | tr -d '\r')" = 1 ]; do sleep 2; done
adb install -r app/build/outputs/apk/debug/app-debug.apk
adb shell am start -n app.pixelpantry.tv/.MainActivity   # or: adb shell monkey -p app.pixelpantry.tv 1
adb exec-out screencap -p > shot.png
```

## Sideloading on the Bravia (Google TV)

1. On the TV: Settings → System → About → tap **Android TV OS build** 7 times to enable developer mode
   (older menus: Settings → Device Preferences → About → **Build**).
2. Settings → System → Developer options → turn on **USB debugging** and, where offered, **Network debugging**
   (ADB over the network, port 5555).
3. Build and install from the Mac (same network), using the TV's IP address:

   ```sh
   ./gradlew :app:assembleRelease
   adb connect <tv-ip>:5555        # accept the "Allow USB debugging?" prompt on the TV the first time
   adb -s <tv-ip>:5555 install -r app/build/outputs/apk/release/app-release.apk
   adb -s <tv-ip>:5555 shell am start -n app.pixelpantry.tv/.MainActivity
   ```

   These are the same commands the emulator walkthrough uses (`adb install -r …/app-release.apk`, `am start`), with
   `-s <tv-ip>:5555` added because the emulator may be attached too. The first install after the signing key
   changed fails with a signature mismatch: uninstall once instead (see "Updating through the server" above).
4. Pixel Pantry appears in the TV's app row (leanback banner). On first start it finds the server by mDNS, or asks
   for `host:port`; after that it starts straight on Home with the stored address and checks it in the background
   (a toast says so if the server does not answer). A page that already shows content keeps it when a refresh
   fails and only toasts "Could not refresh"; a page (or the player) that has nothing loaded yet shows "Cannot
   reach the server" with Retry / Change server.

### Real-TV checklist

The checklist to run on the Bravia (in order) is "Real-TV checklist" in
`../docs/superpowers/notes/2026-10-26-tv-deferred-findings.md`; items 12 to 16 there cover the app updating itself.
