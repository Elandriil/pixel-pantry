# TV app self-update and keeping the PC awake — design

Date: 2026-12-18
Status: approved by the owner 2026-12-18

This is round 1 of four feature rounds the owner asked for on 2026-12-18. The later rounds (player: subtitle
appearance and playback speed; library: genre filter, missing episodes, movie collections, random movie; Google TV
home-screen "Continue watching" and a disk-space view) each get their own design. Round 1 comes first because
every later round ships a new TV app, and this round removes ADB from that.

## Intent

Two small things that make the system easier to live with:

1. **The TV app updates itself from the server.** Today every new app version is built on the Mac and pushed to
   the Bravia with `adb install` over the network. After this change the owner updates the PC the way they do now
   (new zip, replace `PixelPantry.exe`), and the TV notices that the server carries a newer app and offers to
   install it with the remote.
2. **The PC does not fall asleep while the TV is using it.** Today Windows can go to sleep in the middle of an
   episode, and the TV shows "Lost connection to the server".

## Goals

- Updating the PC stays one action: replace one exe. The TV app that belongs to that server build comes with it.
- On the TV an update is: one dialog, one press on "Update", Android's own confirmation, done.
- An update can never get in the way of watching: no prompt during playback, no blocking at startup, and every
  failure leaves the installed app working as before.
- Windows does not sleep while the TV app is in use, and goes back to its normal behaviour by itself when the TV
  stops, when the server quits and when the server crashes.

## Non-goals

- The server updating itself (downloading a new exe). The owner chose manual PC updates; self-updating the server
  can be added later without changing the TV side.
- Wake-on-LAN (waking a PC that is already asleep).
- Keeping the monitor on. Only system sleep is held off; the display may turn off as configured.
- A Play Store build, or updates from anywhere but the paired server.
- A first-install path without ADB. The first version that contains the updater is still sideloaded.

## Anti-goals

- State that can wedge. No "skip this version" list or half-installed update that needs clearing; a stale
  downloaded APK is deleted on the next start. No persistent change to Windows power settings.
- A signing key in the repository. The repo is on GitHub.
- An app update that the TV applies without the owner pressing a button.

## What exists today (for the builder)

- `server/scripts/package-win.sh` cross-compiles `PixelPantry.exe` with `bun build --compile` and puts it with
  `ffprobe.exe`, the `.vbs` launcher and a README into `server/dist/win/`. `publish-dist.sh` zips that folder and
  force-pushes the zip as the single commit of the `dist` branch.
- The admin page is embedded in the exe with a Bun import attribute
  (`import … from "../admin/index.html" with { type: "text" }` in `server/src/http/routes/admin.ts`).
- Everything under `/api` except `/api/info` and `/api/pair` needs the paired TV's bearer token
  (`server/src/http/auth.ts`). The TV's OkHttp client adds it everywhere (`BearerInterceptor`).
- Server config lives in `server/src/config.ts` (`startWithWindows` is the model for a boolean setting with a
  checkbox on the admin page). Windows-specific work so far runs through hidden PowerShell children (`tray.ts`,
  `autostart.ts`).
- The TV app reports progress at most every 30 s while playing and once on pause, stop and episode switch
  (`ProgressReporter.kt`). It sends nothing while paused.
- `tv/app/build.gradle.kts`: `versionCode = 1`, `versionName = "0.1.0"`, both fixed; the release build is not
  minified and is signed with the Mac's debug key. The release APK is 25.9 MB.
- The TV app's manifest asks for `INTERNET` and `ACCESS_NETWORK_STATE` only. Settings shows the app version
  (`SettingsViewModel.version`).

## Related designs of the same day

Two other designs touch the same code. None of the three is built yet and their order is not fixed; a shared piece
is built by whichever lands first and reused by the others.

- **macOS server** (`2026-12-18-pixel-pantry-mac-server-design.md`, approved). It packages `Pixel Pantry.app`
  with a new `package-mac.sh`, and its section 7 keeps the Mac awake with `caffeinate`. It lists auto-update and
  keep-awake on Windows as non-goals of its own.
  - That design says the Mac replaces the Windows PC as the owner's server. The owner corrected this for this
    design on 2026-12-18: the Mac build is for other people who have a Mac, and the owner's own server stays the
    Windows PC. So Windows is the platform this round has to work on, and it is where the owner's TV gets its
    updates.
  - **My call** for the Mac: the routes and the TV side here are platform-neutral, so a Mac server offers the app
    too once it carries one. Embedding the APK in `Pixel Pantry.app` is a small addition to `package-mac.sh`, made
    by whichever of the two designs is built second; it is not part of this round's acceptance.
- **Admin page redesign** (`2026-12-18-admin-redesign-design.md`, draft). It replaces the status boxes and the
  settings form this design adds to. The additions here ("TV app in this build", the keep-awake line and switch)
  go into whichever admin page exists when this is built: on the redesigned page the version belongs on Help &
  logs next to the server version, the switch in Settings beside "Start with Windows / Start at login". The
  redesign also records an in-memory "last seen" time for every authenticated `/api` request; that is the same
  signal keep-awake uses, and there must be one of it.

## Approaches

### How the APK reaches the server

1. **Embedded in the exe (chosen by the owner).** The packaging script builds the APK and compiles it into
   `PixelPantry.exe`, the way the admin page is embedded. Updating the PC stays "replace one file", and the app
   the server offers is always the one built from the same commit, so server API and app cannot drift apart. Cost:
   the exe grows by the APK's size (117 MB → about 143 MB).
2. **A separate file next to the exe.** The app can be swapped without a new server build, but an update is two
   files to copy and they can be mismatched.
3. **The server downloads builds from GitHub.** Rejected by the owner for now (see non-goals).

### How the PC is kept awake

1. **The server tells Windows directly (chosen by the owner).** While the TV is active the server calls
   `SetThreadExecutionState(ES_SYSTEM_REQUIRED)` in `kernel32.dll` every 30 s through `bun:ffi`. Each call only
   resets Windows' idle timer; nothing is left behind when the calls stop, whatever the reason.
2. **A hidden PowerShell helper**, like the tray icon: same Windows call from a child process. One more process to
   start, watch and stop. This is the fallback if `bun:ffi` does not work inside the cross-compiled exe.
3. **Changing the power plan with `powercfg`.** Dropped: a crash mid-playback would leave the PC unable to sleep.

## Design: app self-update

### Versions

- `versionCode` is no longer fixed. It is the number of git commits that touch `tv/`
  (`git rev-list --count HEAD -- tv`), read by Gradle at build time. It grows only when the app changes, so a
  server-only release does not make the TV offer an identical app. `versionName` is `0.1.<versionCode>`.
  **My call**, including the fallback when git is not available (a source archive): `versionCode 1`,
  `versionName "0.1.0-dev"`.
- Consequence the owner should know: an app built from uncommitted changes has the same number as the last commit
  and is not offered as an update. Updates come from committed, published builds; uncommitted work goes on with
  `adb install` as today.

### Signing

- The release build gets its own keystore instead of the Mac's shared debug key. Android installs an update only
  when it is signed with the key of the installed app, and that check is what stops anything else on the network
  from handing the TV a different APK (the API is plain HTTP).
- The keystore and its passwords live outside the repository. **My call:** the keystore at
  `~/.pixel-pantry/tv-release.jks`, referenced with its passwords from a git-ignored `tv/keystore.properties`.
  The builder generates both once and adds the ignore rule.
- Without `tv/keystore.properties` a release build still works (falls back to the debug key, with a Gradle
  warning) so a fresh clone can build; `package-win.sh` however refuses to embed an APK that is not signed with
  the release key.
- The owner must back up the keystore file and `keystore.properties`. Losing them costs one uninstall and ADB
  reinstall (and pairing again), nothing more.
- One-time migration, unavoidable because the key changes: on the Bravia uninstall the current app, `adb install`
  the first build that has the updater, pair again with the PIN.
- From then on a debug build no longer installs over the app on the TV (different key). `tv/README.md` says so;
  the emulator is unaffected.

### Packaging

- `package-win.sh` first builds the release APK (`./gradlew :app:assembleRelease` in `tv/`), then compiles the
  server with that APK embedded. A failing APK build fails the packaging. The script needs `JAVA_HOME` and
  `ANDROID_HOME` as `tv/README.md` describes; when they are missing it says so. It warns when `tv/` has
  uncommitted changes, because that APK carries the last commit's `versionCode` and a TV that already has that
  number will not be offered it.
- The server learns the embedded APK's `versionCode` and `versionName` from the build (AGP writes them to
  `output-metadata.json` next to the APK) and its size and SHA-256 from the file. How the APK and these values get
  into the exe is the builder's choice, with these requirements:
  - `bun run dev` and `bun test` work on a machine where no APK was ever built. The server then simply carries no
    app.
  - A dev server can be pointed at a locally built APK (for example an environment variable with its path), so the
    update flow can be exercised on the emulator.
- **Publishing moves from the `dist` branch to a GitHub Release (owner's decision, see "Publishing").** The zip
  is 96.1 MB today; GitHub refuses pushes with files over 100 MB; the APK adds about 25 MB.

### Server API

All under `/api`, behind the bearer token like everything else.

- `GET /api/app` → `200 { versionCode: number, versionName: string, size: number, sha256: string, url: "/api/app/apk" }`,
  or `404` when this server carries no app (dev). The type goes into `server/src/types.ts`; the contract into
  `server/docs/tv-client-notes.md`.
- `GET /api/app/apk` → the APK, `Content-Type: application/vnd.android.package-archive`, with `Content-Length`.
- The admin page's status block shows which app version the server carries ("TV app in this build: 0.1.57"), so
  the owner can see on the PC what the TV is going to be offered.

### TV app

- New permission `REQUEST_INSTALL_PACKAGES`.
- **When it checks:** every time the app comes to the foreground with a server it can reach (a cold start, coming
  back from the launcher or another app, the TV waking from standby), and every time Settings opens. **My call**,
  after the builder check: an Android TV app's process stays alive for days, so "once per start" would leave the
  owner without the dialog on the evening they updated the server. A failed check (unreachable, 404 from an older
  or dev server, unparsable answer) is logged and otherwise invisible; the next foreground tries again.
- **An update exists when** the server's `versionCode` is greater than the app's own (`BuildConfig.VERSION_CODE`).
  Equal or lower: nothing is shown. The app never offers a downgrade.
- **The dialog** (on Home only; never on the connect or pairing screens and never in the player):

  ```
  ┌──────────────────────────────────────────┐
  │ Update available                         │
  │ 0.1.52 → 0.1.57                          │
  │            [ Update ]   [ Later ]        │
  └──────────────────────────────────────────┘
  ```

  It appears on Home, also when the update was found while another screen was open (shown on the next visit to
  Home). Focus starts on Update. "Later" and BACK close it; the dialog for that version then stays away for 20
  hours. **My call:** that is kept in memory only, so a restarted process asks again, and nothing is stored about
  the decision. A still newer version is offered at once.
- **Settings** shows `App version 0.1.52` as today. When an update exists the row below it is an action:
  `Update to 0.1.57`. It starts the same flow as the dialog's Update button.
- **Update flow:**
  1. If Android does not yet allow Pixel Pantry to install apps, explain it in one sentence and open the system's
     "install unknown apps" setting for the app; when the owner comes back with it allowed, continue. If the TV
     has no such screen to open, say where the setting is ("Settings → Apps → Security & restrictions → Unknown
     sources").
  2. Download the APK into the app's cache directory with progress on screen ("Downloading… 40 %"). BACK cancels.
  3. Check size and SHA-256 against `GET /api/app`. A mismatch is a failed download (it guards against truncated
     files, not against attackers; the signature does that).
  4. Hand the file to Android's installer, which asks its own confirmation.
  5. After installation the new version should be running with as few presses as Android allows. Whether the app
     can restart itself differs between Android versions; where it cannot, ending on the launcher with the updated
     app is acceptable. The builder picks the installer API (PackageInstaller session or install intent) by what
     gives the better result on the Android TV 14 emulator and notes what to verify on the Bravia.
- **Failures** (download error, hash mismatch, installer refusal, owner declining Android's confirmation): a toast
  with the reason in plain words, the installed app carries on, and "Update to …" in Settings stays available.
- Downloaded APKs are deleted when the app starts, so nothing accumulates.
- The installer sits behind an interface, as the player does (`PlayerPort`), so the check, the version comparison,
  the dialog rules and the failure paths are unit-tested without Android.

## Design: keeping the PC awake

- **What counts as "the TV is using the server":** any authenticated `/api` request. **My call**, wider than
  "while playing": it also covers browsing the library, which would otherwise end in "Cannot reach the server"
  when the PC dozes off between two button presses. During playback the 30 s progress reports and the stream
  reads keep it alive.
- **Rule (reconciled with the macOS design, which already records it):** the computer is held awake while the
  last such request is less than 15 minutes old, or while a stream response is still open. The second half comes
  from the macOS design: a paused player sends nothing but keeps its stream connection open, so a long pause with
  the player on screen does not lose the server. Once the player is left and 15 minutes pass without a request,
  holding stops and the computer sleeps according to its own setting counted from that moment. The 15 minutes are
  a constant, not a setting.
- **One tracker, one backend per platform.** The activity tracker (last request, open streams, the setting) is
  shared; Windows resets the idle timer every 30 s while the tracker says "hold", macOS runs `caffeinate` as its
  design describes. Counting open streams means the stream route reports every start and exactly one end
  (finished, aborted or errored), or the computer never sleeps again. Whichever design is built first builds the
  tracker with this rule; the other adds its backend.
- **Setting:** `keepAwake` (boolean, default on) in the server config, a checkbox on the admin page next to
  "Start with Windows": "Keep this computer awake while the TV is in use". It governs every platform's backend
  (the macOS design had no setting; the reconciled rule adds this one). Changing it takes effect without a
  restart.
- **Admin status** says when the PC is being held awake ("Keeping this PC awake: TV active 12 s ago").
- On a platform without a backend the tracker does nothing. A failing call is logged once per server run, not
  every 30 s.
- The TV app makes no periodic request while it sits idle or in the background (checked 2026-12-18: the only
  loop is the scan-status poll in `LibraryScanner`, which ends with the scan). A later change that adds one must
  be excluded from the activity rule, or the computer never sleeps.
- The timing logic (activity, open streams, 15 min window, 30 s tick, setting off) is unit-tested with an injected clock and a
  fake "reset idle timer" function. Whether Windows really stays awake is checked by hand, see below.

## Verification beyond unit tests

- **Emulator (AVD `pantry_tv`):** a dev server carrying an APK with a higher `versionCode` than the installed app,
  both signed with the release key: dialog on Home, Later, Settings row, Update through to the new version running;
  no dialog when versions are equal; a corrupted download ends in a toast and a working app.
- **Windows keep-awake.** The call leaves nothing to inspect (`powercfg /requests` does not list it), so only a
  machine that really goes to sleep proves it. The UTM Windows 11 VM on this Mac is Windows on ARM running the
  x64 exe under emulation and may have no sleep state at all (`powercfg /a` in the VM tells). If it can sleep:
  with the timeout set to 1–2 minutes, the packaged exe keeps it awake while a `curl` loop with the token keeps
  requesting, and lets it sleep about 15 minutes plus the timeout after the last request; quitting the server
  mid-hold lets it sleep on the normal timeout. If it cannot, the VM run only shows that the exe starts and the
  call returns without error (a log line says which path is in use), and the sleep test becomes a step for the
  owner on the real PC. If `bun:ffi` fails in the compiled exe, switch to the PowerShell helper and repeat.
- **Bravia, added to the real-TV checklist in `docs/superpowers/notes/`:** the "install unknown apps" step,
  Android's confirmation with the remote, what happens after installation (relaunch or launcher), and that the
  server address and pairing survive an update.

## Documentation to update

Root `README.md` (what it does, download and update steps), `server/README.md` (packaging, publishing, the stale
"about 60 MB" figure, security model: the app update route), `server/scripts/README.win.txt`, `tv/README.md`
(versioning, signing and keystore backup, the one-time reinstall, updating through the server),
`server/docs/tv-client-notes.md`.

## Left to the builder

- How the APK and its metadata are embedded and found at run time, within the packaging requirements above.
- The installer API on the TV and the relaunch behaviour, within the update-flow requirements above.
- Where the update check lives in the app's structure, and the exact wording of the explanation and error texts
  (English, same tone as the existing strings).
- Whether the keep-awake call is made through `bun:ffi` or the PowerShell fallback, decided by the VM test.

## Publishing (decided by the owner 2026-12-18)

With the APK inside, the Windows zip is about 120 MB, over GitHub's 100 MB limit for a file in a branch, so the
`dist` branch cannot carry it.

- **Chosen: a GitHub Release.** One zip as before, no size limit that matters (2 GB). `publish-dist.sh` uploads
  it to one release that is replaced on every publish, as the `dist` branch's single commit is today. The
  download link becomes `…/releases/latest/download/PixelPantry-win.zip`. Needs the GitHub CLI on the Mac once
  (`brew install gh`, `gh auth login`, both done by the owner); it is not installed today. The `dist` branch is
  left as it is until the owner removes it; the READMEs point to the release.
- **Not chosen: two files on the `dist` branch** (`PixelPantry-win.zip` and a separate `ffprobe-win.zip`). No new
  tooling, but a first install would be two downloads extracted into one folder.

## Found while building (2026-12-18)

What turned out differently from the design above, decided during the build. Each is small enough to change back.

- **A pause is covered by a ping, not by the open stream.** Bun reads a requested file range into memory within
  seconds and has no "response fully sent" signal, so the server sees a stream end long before the TV has the
  data. "A stream response is still open" therefore only means "the server is still reading the file". The promise
  that a long pause with the player on screen does not lose the server is kept from the TV side: while the player
  is on screen and not playing, the app calls `GET /api/ping` (204, no side effects) every 5 minutes. It never does
  so from the background, in standby, on another screen or on the last frame after an item ended (not a pause; a
  TV left there would otherwise hold the computer awake without limit). A repeated progress report was not used
  because the server counts watch time per report. The promise has a limit, seen on the Android TV 14
  emulator (a real TV may differ): the TV's screensaver stops the app as HOME does, so the pings stop with it. A
  pause is therefore covered until the screensaver (or standby) takes over, and the computer may sleep about 15
  minutes later. Whether a pause should survive the screensaver (keeping the screen on while paused) is the
  owner's decision; nothing was changed for it.
- **An update flow that ends without installing snoozes the dialog like "Later"** (cancel, download error, size or
  hash mismatch, declining Android's confirmation, an installer failure). Without this, declining Android's
  confirmation brought "Update available" straight back over the "Update cancelled" toast. "Update to …" in
  Settings stays available.
- **BACK on "Installing…" cancels the update.** Android's confirmation can end up out of reach (a second instance
  of the app on top of it); the dialog then had no way out short of a force-stop.
- **The app checks when it resumes, and once more after the connect screen succeeds.** Android TV's "install
  unknown apps" screen is a side panel that only pauses the app, so a check tied to "started" never continued
  the update after the permission was granted.
- **After the install the launcher is shown.** Android 14 blocks the app from starting itself again
  (`BAL_BLOCK`). Android's confirmation opens with Cancel focused: LEFT, then OK.
- **The prompt's buttons are "Later | Update"** with the focus on Update, the order every other dialog in the app
  uses; the sketch above draws them the other way round.
- **A failed update check is logged** (logcat), as the design says; the plan's interface had left the logger out.
- **The admin page says "Keeping this computer awake: the TV is using it"** under the TV card on Home, and the
  switch has its own "Sleep" panel after "Starting up" in Settings.
- **The Windows zip is 108 MB**, not about 120 MB. Still over GitHub's 100 MB limit for a branch.
- **The release tag does not follow the source.** `win-latest` only anchors the download; the release notes name
  the commit that was built.
- **The ffprobe download picks upstream's newest release line** instead of a pinned one. The pinned 9.0 build
  had been removed upstream and packaging no longer ran.

Not fixed here, recorded in `docs/superpowers/notes/2026-10-26-server-deferred-findings.md`: for the same reason
as the first point, a request for an open-ended range of a large file can be read into the server's memory faster
than the TV takes it.
