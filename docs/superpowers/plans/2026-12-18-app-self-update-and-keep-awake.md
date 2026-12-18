# TV App Self-Update and Keep-Awake Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The Windows server carries the TV app's APK inside its exe and the TV offers to install it; the server keeps Windows from sleeping while the TV uses it.

**Architecture:** The packaging script builds a release-signed APK and compiles it into `PixelPantry.exe` as an embedded file; two new `/api` routes describe and serve it. On the TV a process-wide `AppUpdater` checks on every foreground, owns the prompt/snooze/download/verify/install state, and talks to Android through an `ApkInstaller` port. Keep-awake is the shared `KeepAwake` tracker the macOS plan defines (activity in the last 15 min or an open stream), with a Windows backend that resets the idle timer every 30 s.

**Tech Stack:** Bun 1.3 + TypeScript + Hono (server), `bun build --compile` embedded files, `bun:ffi` → `kernel32.dll`; Kotlin, Compose for TV, OkHttp, Android `PackageInstaller` (TV); Gradle/AGP 8.7; GitHub CLI for publishing.

**Spec:** `docs/superpowers/specs/2026-12-18-app-self-update-and-keep-awake-design.md`

## Global Constraints

- Work on `main`, no branch or worktree. **Other sessions are committing to this working tree at the same time** (admin page redesign, macOS server). Before each task run `git status --short` and `git log --oneline -5`; stage files by explicit path only (never `git add -A` / `git add .`); never commit, revert or reformat a change you did not make.
- UI text is English, in the tone of the existing strings. TV strings go in `tv/app/src/main/res/values/strings.xml`.
- No new server dependencies and no new TV libraries.
- The signing keystore and `tv/keystore.properties` are never committed.
- An update never blocks startup or playback, and every failure leaves the installed app working.
- No persistent change to Windows power settings.
- Nothing is published by an implementer: `publish-dist.sh` is run by the owner.
- Server checks: `cd server && bun test && bunx tsc --noEmit`. TV checks: `cd tv && ./gradlew :app:testDebugUnitTest` with `JAVA_HOME=/opt/homebrew/opt/openjdk@17` and `ANDROID_HOME=$HOME/Library/Android/sdk` exported.
- Scratch files (test data folders, APK copies, compiled smoke binaries) go outside the repo, in a temp directory you create.

## Review Focus

1. The server goes away in the middle of an APK download: a toast, no partial file left behind, and the next attempt works. Task 5.
2. The update check meets a server that answers 401 (not paired), 404 (older server), HTML or nothing: no dialog, no toast, no crash. Task 5.
3. "Update" pressed twice, or pressed in Settings while a flow is already running: one download, one install. Task 5.
4. An exe built with an APK but without usable version metadata: the server starts, logs one warning and carries no app. Task 1.
5. The TV seeks: every seek abandons one stream response and opens another. Each must end "stream open" exactly once or the PC never sleeps again. Task 8.

## File Map

| File | Responsibility |
|------|----------------|
| `server/src/tvApp.ts` (new) | Finds the APK this server carries (embedded or `PANTRY_TV_APK`) and its version, size, hash |
| `server/src/http/routes/app.ts` (new) | `GET /api/app`, `GET /api/app/apk` |
| `server/src/keepAwake.ts` (new unless the macOS plan landed) | Activity tracker and per-platform backends |
| `server/scripts/build-tv-apk.sh` (new) | Builds the release APK for packaging (shared with a future `package-mac.sh`) |
| `server/scripts/package-win.sh`, `publish-dist.sh` | Embed the APK; publish to a GitHub Release |
| `tv/app/build.gradle.kts` | `versionCode` from git, release keystore |
| `tv/.../update/AppUpdater.kt` (new) | All update state and rules, no Android types |
| `tv/.../update/ApkInstaller.kt` (new) | The port to Android's installer |
| `tv/.../update/AndroidApkInstaller.kt`, `InstallStatusReceiver.kt`, `UpdatedReceiver.kt` (new) | The port's Android side |
| `tv/.../ui/update/UpdateDialogs.kt` (new) | Prompt and progress dialogs |

`tv/...` is `tv/app/src/main/kotlin/app/pixelpantry/tv`; tests mirror it under `tv/app/src/test/kotlin/app/pixelpantry/tv`.

---

### Task 1: The server carries an app and serves it

**Files:**
- Create: `server/src/tvApp.ts`, `server/src/http/routes/app.ts`
- Modify: `server/src/types.ts`, `server/src/http/deps.ts`, `server/src/http/app.ts` (add `appRoutes` to `registerRoutes`), `server/src/server.ts`, `server/src/index.ts`, `server/src/http/routes/admin.ts` (status), the admin page (see below), `server/docs/tv-client-notes.md`
- Test: `server/test/tvApp.test.ts`, `server/test/http/app.test.ts` (new), `server/test/http/admin.test.ts` (add)

**Interfaces:**
- Produces:
  ```ts
  // tvApp.ts
  export interface TvApp { versionCode: number; versionName: string; size: number; sha256: string /* lowercase hex */; blob: Blob }
  /** AGP's output-metadata.json: elements[0].versionCode (integer >= 1) and .versionName (non-empty string). Anything else is null. */
  export function parseApkMetadata(json: string): { versionCode: number; versionName: string } | null;
  /**
   * The app this server carries. `envPath` (PANTRY_TV_APK: a path to an APK; `output-metadata.json` is read from the
   * same folder) wins; else the embedded pair whose names match /^tv-app(-[a-z0-9]+)?\.apk$/ and
   * /^tv-app(-[a-z0-9]+)?\.meta$/ (Bun may add a hash); else null. Never throws. An APK without usable metadata is
   * null plus one `log.warn`.
   */
  export function loadTvApp(opts: { embedded: readonly Blob[]; envPath: string | undefined; log: Logger }): Promise<TvApp | null>;
  // types.ts
  export interface AppInfo { versionCode: number; versionName: string; size: number; sha256: string; url: string }
  // deps.ts (optional so existing test deps need no change)
  tvApp?: TvApp | null;
  ```
- `buildDeps` takes an optional `tvApp` and passes it through. `index.ts` awaits `loadTvApp({ embedded: Bun.embeddedFiles, envPath: process.env.PANTRY_TV_APK, log })` before `buildDeps` and logs `TV app in this build: <versionName>` when there is one.
- `GET /api/app` → `200` `AppInfo` with `url: "/api/app/apk"`; `GET /api/app/apk` → the blob with `Content-Type: application/vnd.android.package-archive` and `Content-Length`. Both answer `404 {"error":"This server carries no TV app"}` without one. Both sit behind `apiGuard` like every other route.
- `GET /admin/api/status` gains `tvAppVersion: string | null`.
- Admin page: the line `TV app in this build: 0.1.57`, absent when `tvAppVersion` is null. Which file: if `/admin` serves the redesigned page (`server/src/http/admin/admin.js` exists and `GET /admin` returns it), put it on Help & logs next to the server version; otherwise in the status block of `index.html`. If both pages exist (redesign mid-way, new page at `/admin/new`), do both.

- [ ] **Step 1: Write the failing tests**

`tvApp.test.ts` (embedded blobs are `new File([bytes], name)`; `sha` is `new Bun.CryptoHasher("sha256").update(bytes).digest("hex")`; `META = '{"elements":[{"versionCode":47,"versionName":"0.1.47"}]}'`):

```ts
test("parseApkMetadata reads AGP's file and refuses anything else", () => {
  expect(parseApkMetadata(META)).toEqual({ versionCode: 47, versionName: "0.1.47" });
  for (const bad of ["not json", "{}", '{"elements":[]}', '{"elements":[{"versionCode":"47","versionName":"x"}]}',
    '{"elements":[{"versionCode":0,"versionName":"x"}]}', '{"elements":[{"versionCode":47,"versionName":""}]}'])
    expect(parseApkMetadata(bad)).toBeNull();
});
test("an embedded pair is found, with or without Bun's hash in the names", async () => {
  for (const [a, m] of [["tv-app.apk", "tv-app.meta"], ["tv-app-a1b2c3d4.apk", "tv-app-9f8e7d6c.meta"]]) {
    const app = await loadTvApp({ embedded: [new File([APK], a), new File([META], m)], envPath: undefined, log });
    expect(app).toMatchObject({ versionCode: 47, versionName: "0.1.47", size: APK.length, sha256: sha });
  }
});
test("PANTRY_TV_APK wins over the embedded pair and reads output-metadata.json beside it", async () => { /* dir with app.apk (other bytes) + output-metadata.json versionCode 99 → 99, that file's size and hash */ });
test("no APK anywhere is null without a warning", async () => { /* embedded: [], envPath: undefined → null; log file has no WARN */ });
test("an APK without usable metadata is null with one warning", async () => {
  /* embedded apk only; embedded apk + meta "{}"; envPath to an apk with no json beside it; envPath to a missing file → each null, each exactly one WARN line */
});
```

`http/app.test.ts` (`makeDeps({ tvApp })` with a `TvApp` built from 9 known bytes):

```ts
test("without an app both routes are 404", async () => { /* /api/app and /api/app/apk → 404, json.error "This server carries no TV app" */ });
test("GET /api/app describes the app", async () => {
  expect((await request(app, "/api/app")).json).toEqual({ versionCode: 47, versionName: "0.1.47", size: 9, sha256: sha, url: "/api/app/apk" });
});
test("GET /api/app/apk serves the bytes", async () => {
  const res = await raw(app, "/api/app/apk");
  expect(res.status).toBe(200);
  expect(res.headers.get("Content-Type")).toBe("application/vnd.android.package-archive");
  expect(res.headers.get("Content-Length")).toBe("9");
  expect(new Uint8Array(await res.arrayBuffer())).toEqual(APK);
});
test("both routes need the paired TV's token", async () => { /* headers: { Authorization: "" } → 401 for each */ });
```

`admin.test.ts`: `"status names the TV app this build carries"`: `tvAppVersion` is `"0.1.47"` with the app, `null` without.

- [ ] **Step 2: Run** `cd server && bun test test/tvApp.test.ts test/http/app.test.ts test/http/admin.test.ts`. Expected: the new tests FAIL (module not found / 404 / undefined).
- [ ] **Step 3: Implement** to the interfaces above; add the admin page line; add an "App update" bullet to `tv-client-notes.md` (the two routes, 404 means "no update", compare `versionCode` with the installed one, check `size` and `sha256` after download).
- [ ] **Step 4: Run** `cd server && bun test && bunx tsc --noEmit`. Expected: all pass.
- [ ] **Step 5: Check by hand**: `PANTRY_DATA_DIR=<scratch> PANTRY_TV_APK=<repo>/tv/app/build/outputs/apk/release/app-release.apk bun run dev` (write `<scratch>/config.json` first with `"startWithWindows": false` and a free `port`); the log says `TV app in this build:`; `curl -H "Authorization: Bearer <auth.clientToken from config.json>" http://127.0.0.1:<port>/api/app` shows the version, and the admin page shows the line. Without the variable: 404 and no line. Stop the server you started (by its pid).
- [ ] **Step 6: Commit**

```bash
git add server/src/tvApp.ts server/src/http/routes/app.ts server/src/types.ts server/src/http/deps.ts server/src/http/app.ts server/src/server.ts server/src/index.ts server/src/http/routes/admin.ts server/src/http/admin server/docs/tv-client-notes.md server/test/tvApp.test.ts server/test/http/app.test.ts server/test/http/admin.test.ts
git commit -m "feat(server): the server carries the TV app and serves it at /api/app"
```
(`server/src/http/admin`: add only the page file(s) you edited if another session has changes there.)

---

### Task 2: App version from git, and a release keystore

**Files:**
- Modify: `tv/app/build.gradle.kts`, `.gitignore`, `tv/README.md`
- Create (outside the repo / ignored): `~/.pixel-pantry/tv-release.jks`, `tv/keystore.properties`

**Interfaces:**
- Produces: `versionCode` = the number of commits touching `tv/` (`git rev-list --count HEAD -- .` run in `tv/`), `versionName` = `0.1.<versionCode>`. When git gives no number: `1` and `0.1.0-dev`. The Gradle property `pantryVersionCode` (`-PpantryVersionCode=101`) overrides the number and the name follows it (`0.1.101`); Task 6's emulator check uses it.
- `tv/keystore.properties` keys: `storeFile` (absolute path), `storePassword`, `keyAlias` (`pixelpantry`), `keyPassword`. With the file present the `release` build type signs with it; without it the build falls back to the debug key and prints `WARNING: tv/keystore.properties not found, release APK is signed with the DEBUG key`.

- [ ] **Step 1: Ignore the secrets first.** Add `tv/keystore.properties` and `*.jks` to `.gitignore`.
- [ ] **Step 2: Create the keystore** unless `~/.pixel-pantry/tv-release.jks` already exists (then stop and report; never overwrite a key):

```bash
mkdir -p ~/.pixel-pantry && PW=$(openssl rand -hex 16)
keytool -genkeypair -keystore ~/.pixel-pantry/tv-release.jks -alias pixelpantry -keyalg RSA -keysize 4096 \
  -validity 10000 -storepass "$PW" -keypass "$PW" -dname "CN=Pixel Pantry"
printf 'storeFile=%s\nstorePassword=%s\nkeyAlias=pixelpantry\nkeyPassword=%s\n' \
  "$HOME/.pixel-pantry/tv-release.jks" "$PW" "$PW" > tv/keystore.properties
chmod 600 ~/.pixel-pantry/tv-release.jks tv/keystore.properties
```

- [ ] **Step 3: Change `build.gradle.kts`** to the rules above. Read git through `providers.exec` with the exit value ignored, so a missing git or a source archive gives the fallback instead of a failed build.
- [ ] **Step 4: Verify**

```bash
cd tv && N=$(git rev-list --count HEAD -- .) && ./gradlew :app:assembleRelease
grep -E '"versionCode"|"versionName"' app/build/outputs/apk/release/output-metadata.json   # N and 0.1.N
keytool -printcert -jarfile app/build/outputs/apk/release/app-release.apk | grep "CN=Pixel Pantry"   # one line
./gradlew :app:assembleRelease -PpantryVersionCode=101 && grep '"versionCode"' app/build/outputs/apk/release/output-metadata.json   # 101
mv keystore.properties /tmp/ks.bak && ./gradlew :app:assembleRelease 2>&1 | grep "DEBUG key"; mv /tmp/ks.bak keystore.properties   # the warning
./gradlew :app:testDebugUnitTest   # all pass
git status --short   # keystore.properties is not listed
```

- [ ] **Step 5: `tv/README.md`**: replace the fixed-version and debug-key paragraph: how the version is derived (and that uncommitted work keeps the last commit's number), the keystore location, that **the keystore and `keystore.properties` must be backed up** and what losing them costs (one uninstall + ADB install + pairing again), and that a debug build no longer installs over the release-signed app on the TV.
- [ ] **Step 6: Commit** (the commit itself raises the next build's `versionCode` by one)

```bash
git add tv/app/build.gradle.kts .gitignore tv/README.md
git commit -m "build(tv): versionCode from the commits that touch tv/, release builds signed with their own key"
```

---

### Task 3: The packaging script builds the APK and embeds it

**Files:**
- Create: `server/scripts/build-tv-apk.sh`
- Modify: `server/scripts/package-win.sh`, `server/README.md` (packaging section)

**Interfaces:**
- Consumes: Task 1 (`loadTvApp`'s embedded names), Task 2 (release signing, `output-metadata.json`).
- Produces: `bash scripts/build-tv-apk.sh <out-dir>` writes `<out-dir>/tv-app.apk` and `<out-dir>/tv-app.meta` (a copy of AGP's `output-metadata.json`). It exits 1 with a one-line reason when `JAVA_HOME` or the Android SDK (`ANDROID_HOME`, or `sdk.dir` in `tv/local.properties`) is missing, when `tv/keystore.properties` is missing (`refusing to package an APK signed with the debug key`), or when the Gradle build fails. It prints `WARNING: tv/ has uncommitted changes; this APK carries the last commit's versionCode and a TV that already has that version will not be offered it` when `git status --porcelain -- ../tv` is not empty, and goes on.
- `package-win.sh` calls it with `dist/cache/tv-app` before compiling, and compiles with the two files as extra inputs:
  `bun build --compile --target=bun-windows-x64 --minify --asset-naming="[name].[ext]" ./src/index.ts dist/cache/tv-app/tv-app.apk dist/cache/tv-app/tv-app.meta --outfile "$OUT/PixelPantry.exe"`

- [ ] **Step 1: Write `build-tv-apk.sh`** and change `package-win.sh`.
- [ ] **Step 2: Prove the embedding with a native build** (the Windows exe cannot run here). In a scratch dir:

```bash
cd server && bash scripts/build-tv-apk.sh dist/cache/tv-app
bun build --compile --asset-naming="[name].[ext]" ./src/index.ts dist/cache/tv-app/tv-app.apk dist/cache/tv-app/tv-app.meta --outfile "$SCRATCH/pp-smoke"
# $SCRATCH/data/config.json: {"startWithWindows": false, "port": <free port>}
PANTRY_DATA_DIR="$SCRATCH/data" "$SCRATCH/pp-smoke" & SMOKE=$!
curl -s -H "Authorization: Bearer <auth.clientToken from config.json>" http://127.0.0.1:<port>/api/app          # the versionCode of Task 2
curl -s -H "Authorization: Bearer <token>" http://127.0.0.1:<port>/api/app/apk | shasum -a 256                  # equals: shasum -a 256 dist/cache/tv-app/tv-app.apk
kill $SMOKE
```

Expected: both match. If `/api/app` is 404, print `Bun.embeddedFiles.map(f => f.name)` from a one-line compiled script to see what Bun named them and why they were not embedded; a `.meta` or `.apk` input that Bun bundles instead of embedding is a stop-and-report, not something to work around silently.
- [ ] **Step 3: Run** `bash scripts/package-win.sh`. Expected: it ends with the listing, and `PixelPantry.exe` is about 26 MB larger than before (117 MB → about 143 MB).
- [ ] **Step 4: Failure paths**: with `JAVA_HOME` unset → exit 1 naming it; with `tv/keystore.properties` moved away → exit 1 with the debug-key line (move it back).
- [ ] **Step 5: `server/README.md`**: the packaging section says the APK is built and embedded, what the script needs, and `PANTRY_TV_APK` for a dev server.
- [ ] **Step 6: Commit**

```bash
git add server/scripts/build-tv-apk.sh server/scripts/package-win.sh server/README.md
git commit -m "build(win): the exe embeds the release TV app"
```

---

### Task 4: Publish the zip as a GitHub Release

**Files:**
- Modify: `server/scripts/publish-dist.sh`, `README.md`, `server/README.md` (publishing section, the stale "about 60 MB"), `server/scripts/README.win.txt`

**Interfaces:**
- Produces: `publish-dist.sh [--build]` uploads `dist/PixelPantry-win.zip` to the release tagged `win-latest` (created on first use, title `Pixel Pantry for Windows`), replacing the asset (`gh release upload win-latest … --clobber`), sets the notes to the build date, zip size and source commit, and marks it latest, so `https://github.com/Elandriil/pixel-pantry/releases/latest/download/PixelPantry-win.zip` is the download link. It checks for `gh` and `gh auth status` **before** building or zipping and exits 1 with `GitHub CLI is not set up: brew install gh, then gh auth login`. It no longer touches the `dist` branch, and it does not delete it.

- [ ] **Step 1: Rewrite the script** to that contract. Keep the check that the four files exist in `dist/win`.
- [ ] **Step 2: Verify without publishing**: `bash -n scripts/publish-dist.sh` passes; run it on this Mac, where `gh` is not installed: it exits 1 with the message and `dist/` is unchanged. **Do not install `gh` and do not publish**; that is the owner's step (Task 9).
- [ ] **Step 3: Docs.** Root `README.md`: the download link, the update steps (replace the exe; the TV then offers its own update), "What it does" gains the self-update and keep-awake sentences. `server/README.md`: publishing through a release and why (zip over GitHub's 100 MB branch limit); the old `git clone --branch dist` instructions go. `README.win.txt`: the TV app updates itself after the exe is replaced.
- [ ] **Step 4: Commit**

```bash
git add server/scripts/publish-dist.sh README.md server/README.md server/scripts/README.win.txt
git commit -m "build(server): publish the Windows zip as a GitHub Release (too large for the dist branch with the app inside)"
```

---

### Task 5: The TV's update rules (`AppUpdater`)

**Files:**
- Create: `tv/.../update/AppUpdater.kt`, `tv/.../update/ApkInstaller.kt`
- Modify: `tv/.../api/ApiModels.kt`, `tv/.../api/ApiClient.kt`
- Test: `tv/.../update/AppUpdaterTest.kt` (new, with a `FakeSource` and `FakeInstaller` in the same file), `tv/.../api/ApiClientTest.kt` (add)

**Interfaces:**
- Produces:
  ```kotlin
  // ApiModels.kt
  @Serializable data class AppInfo(val versionCode: Int, val versionName: String, val size: Long, val sha256: String, val url: String)

  // ApkInstaller.kt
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
      data object Declined : InstallResult
      data class Failed(val reason: String) : InstallResult
  }

  // AppUpdater.kt
  interface UpdateSource {
      /** null when the server carries no app (404). Throws ApiException otherwise. */
      suspend fun appInfo(): AppInfo?
      /** Writes the body of the server-relative [url] to [dest], calling [onProgress] with the bytes written so far. Throws ApiException. */
      suspend fun download(url: String, dest: File, onProgress: (Long) -> Unit)
  }
  data class Installed(val versionCode: Int, val versionName: String)

  class AppUpdater(
      private val source: UpdateSource, private val installer: ApkInstaller, val installed: Installed,
      private val dir: File,                 // <cacheDir>/update
      private val clock: () -> Long,         // ms, monotonic
      private val scope: CoroutineScope, private val toast: (String) -> Unit, private val strings: Strings,
  ) {
      data class Strings(val downloadFailed: (reason: String) -> String, val corrupt: String,
                         val installFailed: (reason: String) -> String, val cancelled: String)
      sealed interface Step {
          data object Idle : Step
          data class NeedsPermission(val manual: Boolean) : Step   // manual: no settings screen could be opened
          data class Downloading(val percent: Int) : Step
          data object Installing : Step
      }
      val available: StateFlow<AppInfo?>   // the server's app when its versionCode > installed.versionCode
      val prompt: StateFlow<AppInfo?>      // what the Home dialog shows; null = no dialog
      val step: StateFlow<Step>
      suspend fun check()                  // never throws, never toasts
      fun onForeground()                   // launches check(); continues a NeedsPermission flow once canInstall() is true
      fun later()                          // hides the prompt and snoozes that versionCode
      fun update()                         // starts the flow for `available`; ignored unless step is Idle
      fun openPermissionSettings()
      fun cancel()                         // from NeedsPermission or Downloading back to Idle
      companion object { const val SNOOZE_MS = 20 * 60 * 60_000L }
  }
  ```
- `ApiClient` implements `UpdateSource`. `download` sends the bearer token and uses the shared OkHttp client; `appInfo` maps 404 to null.
- Rules the signatures do not say: `prompt` is recomputed by `check()` and `later()` only (no timers): it is `available` unless that `versionCode` was snoozed less than `SNOOZE_MS` ago. A different `versionCode` is never snoozed. The download goes to `dir/pixel-pantry-<versionCode>.apk`; after it, size then SHA-256 (lowercase hex) are compared with the `AppInfo`; any failure deletes the file. `check()` deletes everything in `dir` when `step` is `Idle`. `update()` hides the prompt. Every way out of the flow ends in `Step.Idle`.

- [ ] **Step 1: Write the failing tests** (`runTest`; `installed = Installed(52, "0.1.52")`; `FakeSource.info` settable, `downloads` counts calls, `body` is what it writes, `failAfter` makes it throw `ApiException(0, "Cannot reach x")` after writing half):

```kotlin
@Test fun newerVersionIsOfferedAndPrompted()         // info 57 → available?.versionCode == 57, prompt == available
@Test fun sameOrOlderVersionIsNotOffered()           // info 52, then 51 → available == null, prompt == null
@Test fun checkFailuresAreSilent()                   // appInfo throws ApiException(0), (401), (-1), returns null → no toast, nothing thrown, available == null
@Test fun aFailedCheckKeepsTheLastOffer()            // 57 offered, next check throws → available stays 57 (the server was just unreachable)
@Test fun laterSnoozesThatVersionFor20Hours()        // later(); check() → prompt null, available 57; clock += SNOOZE_MS - 1; check() → null; clock += 1; check() → 57
@Test fun aNewerVersionEndsTheSnooze()               // later() on 57; info 58; check() → prompt?.versionCode == 58
@Test fun updateDownloadsVerifiesAndInstalls()       // step passes Downloading(..) and Installing; installer got a file whose bytes == body; Done → Idle
@Test fun progressIsAPercentageOfTheAnnouncedSize()  // onProgress(size/2) → Downloading(50); never above 100
@Test fun hashMismatchIsAFailedDownload()            // toast == strings.corrupt; installer not called; dir empty; step Idle; available still 57
@Test fun sizeMismatchIsAFailedDownload()            // same expectations
@Test fun downloadErrorToastsAndLeavesNoFile()       // failAfter → toast == strings.downloadFailed("Cannot reach x"); dir empty; Idle; a second update() installs
@Test fun updateWhileRunningDoesNothing()            // update(); update() → source.downloads == 1, installer.installs == 1
@Test fun missingPermissionAsksFirstAndContinuesOnForeground()
    // canInstall false → NeedsPermission(manual = false), downloads == 0; openPermissionSettings() with the fake returning false → NeedsPermission(manual = true);
    // canInstall = true; onForeground() → the download runs
@Test fun cancelDuringDownloadStopsAndCleansUp()     // cancel() → Idle, dir empty, no toast, installer not called
@Test fun declinedAndFailedInstallsToast()           // Declined → strings.cancelled; Failed("x") → strings.installFailed("x"); both end Idle with dir empty
@Test fun staleDownloadsAreDeletedByACheck()         // a file in dir before check() is gone after it; during Downloading it is left alone
```

`ApiClientTest` (MockWebServer): `appInfo` parses a 200; 404 → null; 500 → `ApiException(500, …)`; `download` writes the body to the file, the last `onProgress` value equals its length, the request carries `Authorization: Bearer …`; `download` of a 404 throws `ApiException(404, …)` and of a dropped connection `ApiException(0, …)`.

- [ ] **Step 2: Run** `cd tv && ./gradlew :app:testDebugUnitTest --tests '*AppUpdaterTest' --tests '*ApiClientTest'`. Expected: compile errors, then FAIL.
- [ ] **Step 3: Implement** to the interfaces and rules above.
- [ ] **Step 4: Run** `cd tv && ./gradlew :app:testDebugUnitTest`. Expected: all pass.
- [ ] **Step 5: Commit**

```bash
git add tv/app/src/main/kotlin/app/pixelpantry/tv/update tv/app/src/main/kotlin/app/pixelpantry/tv/api/ApiModels.kt tv/app/src/main/kotlin/app/pixelpantry/tv/api/ApiClient.kt tv/app/src/test/kotlin/app/pixelpantry/tv/update tv/app/src/test/kotlin/app/pixelpantry/tv/api/ApiClientTest.kt
git commit -m "feat(tv): update rules: check, snooze, download, verify, install through a port"
```

---

### Task 6: Android's installer, the dialogs, the Settings row, and the emulator check

**Files:**
- Create: `tv/.../update/AndroidApkInstaller.kt`, `tv/.../update/InstallStatusReceiver.kt`, `tv/.../update/UpdatedReceiver.kt`, `tv/.../ui/update/UpdateDialogs.kt`
- Modify: `tv/app/src/main/AndroidManifest.xml`, `tv/.../di/AppContainer.kt`, `tv/.../MainActivity.kt`, `tv/.../ui/nav/NavGraph.kt`, `tv/.../ui/settings/SettingsScreen.kt`, `tv/.../ui/components/ConfirmDialog.kt`, `tv/app/src/main/res/values/strings.xml`, `docs/superpowers/notes/2026-10-26-tv-deferred-findings.md` (real-TV checklist)
- Test: `tv/.../di/AppContainerTest.kt` (add: `appUpdater` is one instance and reports `BuildConfig.VERSION_CODE`)

**Interfaces:**
- Consumes: Task 5 (`AppUpdater`, `ApkInstaller`, `InstallResult`, `Installed`).
- Produces:
  - `class AndroidApkInstaller(context: Context) : ApkInstaller`. `canInstall` = `packageManager.canRequestPackageInstalls()`. `openPermissionSettings` starts `Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES` for `package:<id>` and returns false when nothing handles it. `install` uses a `PackageInstaller` session; its status comes back through `InstallStatusReceiver` (not exported): `STATUS_PENDING_USER_ACTION` starts the confirmation activity Android hands over, `STATUS_SUCCESS` → `Done`, `STATUS_FAILURE_ABORTED` → `Declined`, anything else → `Failed(<Android's status message, or "status N">)`.
  - `UpdatedReceiver` (`ACTION_MY_PACKAGE_REPLACED`, not exported) tries to start `MainActivity` and swallows a refusal: where Android blocks it, ending on the launcher is accepted (spec).
  - Manifest: `<uses-permission android:name="android.permission.REQUEST_INSTALL_PACKAGES" />` and the two receivers.
  - `AppContainer.appUpdater: AppUpdater` (lazy, one per process): `source = api`, `Installed(BuildConfig.VERSION_CODE, BuildConfig.VERSION_NAME)`, `dir = File(app.cacheDir, "update")`, `clock = SystemClock::elapsedRealtime`, `scope`, `toast = toaster::show`.
  - `MainActivity.onStart` calls `container.appUpdater.onForeground()`.
  - `ConfirmDialog` gains `cancelLabel: String = stringResource(R.string.dialog_cancel)` and `focusConfirm: Boolean = false`; existing callers are unchanged.
- Where things show (in `NavGraph`, beside `ToastHost`):
  - The prompt: only while the current route is `Routes.HOME`, `prompt` is not null and `step` is `Idle`. Title `Update available`, body `<installed.versionName> → <prompt.versionName>`, buttons `Update` (focused) and `Later`; BACK is Later.
  - The flow dialog: on every route except the player and the connect screen while `step` is not `Idle`. `NeedsPermission(false)`: title and body below, buttons `Open settings` (focused) and `Cancel`. `NeedsPermission(true)`: the manual text and `Cancel`. `Downloading`: `Downloading… 40 %`, BACK cancels. `Installing`: `Installing…`, no buttons.
  - Settings: under the `App version` row, only while `available` is not null, a focusable row `Update to <versionName>` that calls `update()`. Opening Settings calls `check()`.
- Strings (exact):

  | name | text |
  |------|------|
  | `update_title` | `Update available` |
  | `update_versions` | `%1$s → %2$s` |
  | `update_update` | `Update` |
  | `update_later` | `Later` |
  | `settings_update_to` | `Update to %1$s` |
  | `update_permission_title` | `Allow Pixel Pantry to install updates` |
  | `update_permission_body` | `Android asks for this once. Turn it on for Pixel Pantry on the next screen, then press BACK to come back here.` |
  | `update_permission_open` | `Open settings` |
  | `update_permission_manual` | `This TV has no shortcut to that setting. Open Settings → Apps → Security & restrictions → Unknown sources, turn it on for Pixel Pantry, then come back.` |
  | `update_downloading` | `Downloading… %1$d %%` |
  | `update_installing` | `Installing…` |
  | `update_failed_download` | `Update failed: could not download it (%1$s)` |
  | `update_failed_corrupt` | `Update failed: the download was incomplete. Try again.` |
  | `update_failed_install` | `Update failed: %1$s` |
  | `update_cancelled` | `Update cancelled` |

- [ ] **Step 1: Write the container test, see it fail, implement everything above, run** `cd tv && ./gradlew :app:testDebugUnitTest :app:assembleDebug`. Expected: all pass, it builds.
- [ ] **Step 2: Build the two APKs for the check.** `./gradlew :app:assembleRelease -PpantryVersionCode=100`, copy the APK to `$SCRATCH/old.apk`; then `-PpantryVersionCode=101` and copy `app/build/outputs/apk/release/` (APK and `output-metadata.json`) to `$SCRATCH/new/`.
- [ ] **Step 3: Emulator, start state.** AVD `pantry_tv` (`tv/README.md`, "Emulator"). `adb uninstall app.pixelpantry.tv` (the debug-signed one), `adb install $SCRATCH/old.apk`. Dev server as in Task 1 Step 5 with `PANTRY_TV_APK=$SCRATCH/new/app-release.apk`. In the app: address `10.0.2.2:<port>`, then the PIN from `config.json`. Read the screen with `adb shell uiautomator dump`.
- [ ] **Step 4: Observe, in this order** (each line is a pass/fail):
  1. Home shows `Update available` and `0.1.100 → 0.1.101`, focus on `Update`.
  2. `Later` closes it. HOME key, relaunch the app: no dialog. Settings shows `Update to 0.1.101`.
  3. Play something, leave the player, come back to Home: still no dialog (snoozed), and no dialog ever appeared in the player.
  4. Corrupt download: `truncate -s 1000000 $SCRATCH/new/app-release.apk` while the server runs; press `Update to 0.1.101`. If the permission dialog comes first, `Open settings`, allow, BACK (record whether the emulator has that screen; if not, the manual text shows, and `adb shell appops set app.pixelpantry.tv REQUEST_INSTALL_PACKAGES allow` stands in for the owner). Expected: toast `Update failed: the download was incomplete. Try again.`, the app works, the row is still there.
  5. Restore the APK copy and restart the dev server. `Update to 0.1.101` → `Downloading…` → Android's confirmation → confirm. Expected: `adb shell dumpsys package app.pixelpantry.tv | grep versionCode` says 101. Record whether the app came back by itself or the launcher is shown.
  6. Open the app: Home loads without the connect or PIN screen (address and pairing survived); no dialog; Settings has no update row and says `0.1.101`.
  If the `PackageInstaller` session cannot get through Android's confirmation on the emulator, switch `install` to an `ACTION_VIEW` install intent through a `FileProvider` and repeat from 5; say so in the commit message.
- [ ] **Step 5: Stop** the emulator (`adb -s emulator-5554 emu kill`) and the dev server you started.
- [ ] **Step 6: Real-TV checklist.** Append to the checklist in `docs/superpowers/notes/2026-10-26-tv-deferred-findings.md`: the one-time uninstall + `adb install` + pairing; whether "Open settings" reaches the unknown-sources screen on the Bravia; Android's confirmation with the remote; what is on screen after the install (the result recorded in Step 4.5 for the emulator); address and pairing survive.
- [ ] **Step 7: Commit**

```bash
git add tv/app/src/main/AndroidManifest.xml tv/app/src/main/kotlin/app/pixelpantry/tv/update tv/app/src/main/kotlin/app/pixelpantry/tv/ui/update tv/app/src/main/kotlin/app/pixelpantry/tv/di/AppContainer.kt tv/app/src/main/kotlin/app/pixelpantry/tv/MainActivity.kt tv/app/src/main/kotlin/app/pixelpantry/tv/ui/nav/NavGraph.kt tv/app/src/main/kotlin/app/pixelpantry/tv/ui/settings/SettingsScreen.kt tv/app/src/main/kotlin/app/pixelpantry/tv/ui/components/ConfirmDialog.kt tv/app/src/main/res/values/strings.xml tv/app/src/test/kotlin/app/pixelpantry/tv/di/AppContainerTest.kt docs/superpowers/notes/2026-10-26-tv-deferred-findings.md
git commit -m "feat(tv): the app offers and installs the update its server carries"
```

---

### Task 7: The keep-awake tracker and the Windows backend

**Before starting, check whether the macOS plan's keep-awake has landed**: `ls server/src/keepAwake.ts; grep -rn "keepAwake" server/src | head`.
- **Not there:** build the tracker here exactly to the interface in `docs/superpowers/plans/2026-12-18-pixel-pantry-mac-server.md`, Task 8 ("Interfaces" block and "The rule"), with its tracker tests (the five tests from `"activity holds for 15 minutes after the last request"` to `"stop releases and nothing holds afterwards"`, and its `rig` helper). Leave `caffeinateBackend` to that plan; `backendFor` returns null for `darwin` until it adds it.
- **There:** keep it and its names, and add only the Windows backend below.

**Files:**
- Create or modify: `server/src/keepAwake.ts`, `server/test/keepAwake.test.ts`

**Interfaces:**
- Consumes (or builds, see above): `KEEP_AWAKE_WINDOW_MS`, `AwakeBackend { hold(): void; release(): void }`, `KeepAwake` (`activity()`, `streamOpened(): () => void`, `refresh()`, `stop()`, `holding()`), `backendFor(platform, pid)`.
- Produces:
  ```ts
  export const WINDOWS_RESET_MS = 30_000;
  export const ES_SYSTEM_REQUIRED = 0x00000001;
  /**
   * hold(): calls `reset` now and every WINDOWS_RESET_MS until release(). Both are idempotent. A throwing `reset`
   * is passed to `onError` the first time only and never rethrown; the ticking goes on.
   */
  export function windowsBackend(reset: () => void, opts?: {
    setTimer?: (fn: () => void, ms: number) => unknown;   // default setInterval, unref'd
    clearTimer?: (t: unknown) => void;                    // default clearInterval
    onError?: (err: unknown) => void;
  }): AwakeBackend;
  /** `SetThreadExecutionState(ES_SYSTEM_REQUIRED)` in kernel32.dll through bun:ffi; null when it cannot be opened. */
  export function kernel32Reset(): (() => void) | null;
  ```
  `backendFor("win32", pid, log?)` returns `windowsBackend(kernel32Reset()!, { onError: … log.warn once })`, or null (with one `log.warn`) when `kernel32Reset()` is null. The optional third parameter is new; other platforms are as they were.
- `ES_SYSTEM_REQUIRED` without `ES_CONTINUOUS` only resets Windows' idle timer, so nothing has to be undone on release, quit or crash. Do not add `ES_CONTINUOUS` or `ES_DISPLAY_REQUIRED`.

- [ ] **Step 1: Write the failing tests** (fake timer: `setTimer` stores `fn`, `tick()` calls it):

```ts
test("windowsBackend resets at once and on every tick until released", () => {
  b.hold(); expect(resets).toBe(1);
  tick(); tick(); expect(resets).toBe(3);
  b.release(); expect(cleared).toBe(1);
  b.hold(); b.hold(); expect(resets).toBe(4); expect(timersStarted).toBe(2);   // second hold of a pair does nothing
  b.release(); b.release(); expect(cleared).toBe(2);
});
test("a failing reset is reported once and never thrown", () => {
  /* reset throws: hold() and three ticks do not throw; onError called exactly once */
});
test("backendFor: Windows gets a backend only when kernel32 can be opened", () => {
  /* on this Mac: backendFor("win32", 1, log) is null and the log has one WARN; backendFor("linux", 1) is null with no warning */
});
```
Plus the tracker tests named above when the tracker is built here.

- [ ] **Step 2: Run** `cd server && bun test test/keepAwake.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** `kernel32Reset` must not open the library on other platforms (return null first) and must catch a failing `dlopen`.
- [ ] **Step 4: Run** `cd server && bun test && bunx tsc --noEmit`. Expected: all pass.
- [ ] **Step 5: Commit**

```bash
git add server/src/keepAwake.ts server/test/keepAwake.test.ts
git commit -m "feat(server): keep-awake backend for Windows (resets the idle timer while the TV is active)"
```

---

### Task 8: Wire keep-awake in

**Before starting, check what is wired already**: `grep -n "keepAwake" server/src/config.ts server/src/http/auth.ts server/src/http/routes/stream.ts server/src/index.ts`. The wiring is specified in `docs/superpowers/plans/2026-12-18-pixel-pantry-mac-server.md`, Task 9 ("Interfaces" and its eight tests in Step 1). Whatever of it is missing is built here to that text; whatever is there is kept. This task's own additions are below.

**Files:**
- Modify: `server/src/config.ts`, `server/src/http/deps.ts`, `server/src/http/auth.ts`, `server/src/http/routes/stream.ts`, `server/src/http/routes/admin.ts`, `server/src/server.ts`, `server/src/index.ts`, the admin page
- Test: `server/test/config.test.ts`, `server/test/http/admin.test.ts`, `server/test/http/auth.test.ts`, `server/test/http/stream.test.ts` (add to each)

**Interfaces:**
- Consumes: Task 7.
- Produces, beyond the macOS plan's Task 9:
  - `Deps.keepAwake?: { activity(): void; streamOpened(): () => void; holding(): boolean }` (adds `holding`).
  - `status.keepAwakeHolding: boolean` (false without a tracker).
  - `index.ts` passes the logger: `backendFor(process.platform, process.pid, log)`, and logs once at start which it is: `keep-awake: Windows idle timer reset` / `keep-awake: not available on this platform`.
  - The switch's label is `Keep this computer awake while the TV is in use` on every platform (the spec's wording; replace a platform-specific label if one landed). It sits beside the autostart setting and is hidden unless `status.keepAwakeSupported`. While `status.keepAwakeHolding` the page says `Keeping this computer awake: the TV is using it`, on the redesigned page on Home under the TV card, on the old page in the status block (same file rule as Task 1).
  - `apiGuard` calls `deps.keepAwake?.activity()` in the same place `deps.presence.seen(...)` is called.

- [ ] **Step 1: Add the failing tests**: the eight of the macOS plan's Task 9 Step 1 that are not there yet, and:

```ts
test("status says whether the computer is being held awake", async () => {
  /* fake tracker holding() true → keepAwakeHolding true; false → false; no tracker → false and keepAwakeSupported false */
});
test("seeking: ten abandoned range requests each end their stream once", async () => {
  /* ten GETs with Range: bytes=<n>-, each body cancelled after the first chunk; then one read to the end.
     The fake tracker saw 11 opens and 11 ends, and never more ends than opens at any moment. */
});
```

- [ ] **Step 2: Run** the four test files. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `cd server && bun test && bunx tsc --noEmit`. Expected: all pass.
- [ ] **Step 5: Check by hand** with `bun run dev` on this Mac (scratch data dir as in Task 1): the log says `keep-awake: not available on this platform` (or the macOS line if that backend landed); the admin page shows no switch (or the macOS one); `PUT /admin/api/config {"keepAwake": false}` then `GET` returns false and `config.json` keeps every other key.
- [ ] **Step 6: Commit**

```bash
git add server/src/config.ts server/src/http/deps.ts server/src/http/auth.ts server/src/http/routes/stream.ts server/src/http/routes/admin.ts server/src/server.ts server/src/index.ts server/src/http/admin server/test/config.test.ts server/test/http/admin.test.ts server/test/http/auth.test.ts server/test/http/stream.test.ts
git commit -m "feat(server): the computer stays awake while the TV uses the server (setting on the admin page)"
```

---

### Task 9: The Windows check, the docs, and the owner's steps

**Files:**
- Modify: `server/README.md` (keep-awake section, security model: the app route), `README.md` if Task 4 left the keep-awake sentence out, `docs/superpowers/notes/2026-10-26-server-deferred-findings.md` (owner checklist)

- [ ] **Step 1: Full run.** `cd server && bun test && bunx tsc --noEmit`; `cd tv && ./gradlew :app:testDebugUnitTest`; `cd server && bash scripts/package-win.sh`. Expected: all pass, the exe is built.
- [ ] **Step 2: Windows VM (UTM), if it is available to you.** Copy `server/dist/win` in and start it. Expected in `data/logs/server.log`: `TV app in this build: …` and `keep-awake: Windows idle timer reset` (not the `kernel32` warning). `curl` with the token to `/api/app` answers. Run `powercfg /a`:
  - If a sleep state is available: set the sleep timeout to 2 minutes; a loop of `curl` with the token every 20 s keeps the VM awake for 6 minutes; quit the server from the tray and the VM sleeps within its timeout.
  - If none is (expected on Windows-on-ARM under UTM): record that the sleep test moves to the owner's PC.
  - If the log has the `kernel32` warning: `bun:ffi` does not work in the compiled exe. Replace `kernel32Reset` with a hidden PowerShell child in the style of `tray.ts` (`Add-Type` P/Invoke of `SetThreadExecutionState`; it reads lines from stdin and resets on each; the backend's `reset` writes a line; the child ends when stdin closes), keep `windowsBackend` and its tests, and repeat this step.
  If the VM is not available, record that too and go on.
- [ ] **Step 3: Docs.** `server/README.md`: what keeps the computer awake (the rule in one paragraph, the setting, that the display may still turn off), and under the security model that `/api/app/apk` is served to the paired TV only and that Android accepts it only when it is signed with the owner's key.
- [ ] **Step 4: The owner's checklist**, appended to `docs/superpowers/notes/2026-10-26-server-deferred-findings.md` under a new heading "After the self-update and keep-awake work":
  1. Back up `~/.pixel-pantry/tv-release.jks` and `tv/keystore.properties`.
  2. `brew install gh`, `gh auth login`, then `cd server && bun run publish:dist`; the download link in `README.md` now works; remove the `dist` branch when you no longer need it (`git push origin --delete dist`).
  3. On the PC: replace `PixelPantry.exe`; the admin page shows "TV app in this build".
  4. On the Bravia, once: uninstall Pixel Pantry, `adb install` the release APK, pair with the PIN.
  5. From then on: a new exe on the PC, and the TV offers `Update available` the next time the app is opened.
  6. Keep-awake on the real PC (and whatever Step 2 could not show): set Windows' sleep timeout to a few minutes, play something for longer than that, pause with the player open for longer than that; the PC stays up. Leave the player; about 15 minutes plus the timeout later the PC sleeps.
- [ ] **Step 5: Commit**

```bash
git add server/README.md README.md docs/superpowers/notes/2026-10-26-server-deferred-findings.md
git commit -m "docs: self-update and keep-awake in the READMEs, owner checklist"
```

---

## Not in this plan

- Embedding the APK in `Pixel Pantry.app`: `package-mac.sh` calls `scripts/build-tv-apk.sh` and passes the two files to its own `bun build --compile`, once that script exists (spec, "Related designs").
- The server updating itself, Wake-on-LAN, keeping the display on (spec non-goals).
- The later feature rounds (player, library, Google TV home screen and disk space): each has its own design first.
