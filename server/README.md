# Pixel Pantry server

Home media server (Bun + TypeScript). Scans the configured library folders, matches titles via TMDB, serves the library and streams files over HTTP, advertises itself on the LAN (mDNS), and shows a tray icon on Windows.

## Development

```
bun install
bun run dev          # runs src/index.ts, data in server/data/
bun test             # full test suite
bunx tsc --noEmit    # type check
```

Layout: `src/` (server code: `http/`, `library/`, `metadata/`, `subtitles/`, `playback/`, `db/`, `fs/`), `src/http/admin/` (`index.html`, `admin.css`, `logic.js`, `admin.js`: the admin page, embedded in the exe and served as one document), `test/`, `scripts/` (packaging), `assets/icon.svg` (the app's mark; `bun run icons` redraws the tray icon in `src/tray-icon.ts` from it, needs `rsvg-convert`).

Notes for the TV client (progress reporting, URLs, subtitle ids, address check): `docs/tv-client-notes.md`.

## Data directory

`data/` next to the exe (or `server/data/` in dev). Override with `PANTRY_DATA_DIR`.

- `pantry.db` (the database), `config.json` (settings and the pairing secrets) and `images/` (cached artwork)
- `logs/server.log`; past 5 MB it is renamed `server.log.1` and a new one starts
- `tray.ps1`, rewritten at every start on Windows (the tray icon's script)

The port is `port` in `config.json` (8765 by default; admin page, Settings, "Port"; a change needs a restart). The scanner takes `.mkv .mp4 .m4v .avi .webm .ts .mov .wmv` files and ignores everything else.

`FFPROBE_PATH` overrides the ffprobe location; the exe looks for `ffprobe.exe` beside itself.

## Packaging for Windows

```
bun run package:win
```

Cross-compiles on any OS and writes `dist/win/PixelPantry.exe`, `dist/win/ffprobe.exe`, `dist/win/Start Pixel Pantry.vbs` and `dist/win/README.txt` (source: `scripts/README.win.txt`). Copy the `dist/win` folder to the Windows PC. The script fails if any of the four files is missing.

The exe also carries the release TV app (about 26 MB), which the server offers to the TV at `/api/app`. `scripts/build-tv-apk.sh <out-dir>` builds it (`./gradlew :app:assembleRelease` in `tv/`) and writes `tv-app.apk` and `tv-app.meta` (AGP's `output-metadata.json`) to `<out-dir>`; `package-win.sh` runs it into `dist/cache/tv-app` and compiles both files into the exe. It needs `JAVA_HOME` (JDK 17), the Android SDK (`ANDROID_HOME`, or `sdk.dir` in `tv/local.properties`) and `tv/keystore.properties` (the release key; without it the script refuses to build rather than ship a debug-signed APK, and the Gradle build fails when one of its four keys is missing), and it warns when `tv/` has uncommitted changes, because the APK's `versionCode` is the number of committed changes to `tv/`. After the build it checks that number against `git rev-list --count HEAD -- .` in `tv/` and fails when they differ (a build without git, or a commit made while it was building: run it again); a failed run leaves nothing in `<out-dir>`. A dev server (`bun run dev`) carries no app unless `PANTRY_TV_APK` points at an APK (with its `output-metadata.json` in the same folder).

`ffprobe.exe` is downloaded by `scripts/fetch-ffprobe-win.sh` from the FFmpeg-Builds project's "latest" release (the static LGPL win64 build of the newest release line it carries, found by reading the release's asset list so an upstream rotation does not break it; cached in `dist/cache/`; `FFPROBE_WIN_ASSET` names an asset in that release and `FFPROBE_WIN_URL` a full URL, either skips the lookup) rather than taken from `ffprobe-static`, whose bundled FFmpeg 4.4 dates from 2021: ffprobe parses every file that lands in the library, so it should be a maintained build. A download goes to a `.part` file first, so an interrupted one is never taken for a cached zip. Rebuild (or rerun the script) now and then to pick up FFmpeg fixes.

At the end `package-win.sh` writes `dist/win.build-info` (beside `dist/win`, so it is not in the zip): the commit, whether the tree had uncommitted changes, the build date, the TV app's version and the ffprobe asset. The release notes are made from it.

Note: `--windows-hide-console` is only available when building on Windows, so the cross-compiled exe shows a console window when started directly. `Start Pixel Pantry.vbs` launches it hidden; building on Windows itself with `--windows-hide-console` removes the console entirely.

## Getting the build onto the Windows PC

`dist/` is git-ignored. The zip carries the exe with the TV app inside (the exe is about 143 MB, `ffprobe.exe` about 138 MB, the zip about 110 MB), which is over GitHub's 100 MB limit for a file in a branch, so it is published as a GitHub Release instead. `bun run publish:dist` builds, zips `dist/win` and uploads `dist/PixelPantry-win.zip` to the release tagged `win-latest` (title "Pixel Pantry for Windows", created on first use), replacing the asset, setting the notes to the build date, zip size, source commit, TV app version and ffprobe build (from `dist/win.build-info`), and marking it latest, so rebuilds never pile up. A `dist/win` packaged before that file existed is refused: package again. It needs the GitHub CLI and checks for it before building: `brew install gh`, then `gh auth login`. Without `--build` (`bash scripts/publish-dist.sh`) it zips the existing `dist/win`. The download link is stable:

```
https://github.com/Elandriil/pixel-pantry/releases/latest/download/PixelPantry-win.zip
```

On the Windows PC: download the zip, extract it, and copy the `win` folder anywhere. To update later, download the new zip, quit the server (a running exe cannot be replaced), replace `PixelPantry.exe` only (keep `data`) and start it again; the TV then offers its own update from the new exe. The release notes say which commit the zip was built from (with "plus uncommitted changes" when the tree was dirty); the tag `win-latest` only anchors the download, it does not follow the source, so the release page's "Source code" archives are not the build's source. If a publish fails part-way (the upload can leave the release without a zip), run it again. The old `dist` branch is no longer used.

## First run on Windows

1. Double-click `Start Pixel Pantry.vbs` (hides the console window; double-clicking `PixelPantry.exe` directly also works but shows a console window). SmartScreen: "More info" then "Run anyway". From then on it starts with Windows by itself (admin page, Settings, panel "Starting up", switch "Start with Windows", on by default: a `Pixel Pantry` value in `HKCU\...\Run` pointing at the .vbs, refreshed at every start, so moving the folder is fine).
2. Allow it through Windows Firewall on **private** networks when prompted.
3. Open `http://localhost:8765/admin` on the PC itself. The first time it opens on Setup, which walks through four steps ("Choose your folders", "Turn on posters and descriptions", "Connect your TV", "Subtitle search (optional)"); each of them is also in the menu, for later ("Skip setup").
4. "Choose your folders": "Add a folder" asks what is in it (TV shows, Anime or Movies) and then opens a folder browser; "Or paste a path" takes a typed one (e.g. `D:\Media\tv`, `D:\Media\movies`, `D:\October movies`). A folder inside, around or equal to another library folder is refused, and a folder's type cannot be changed afterwards (remove it and add it again). "Turn on posters and descriptions": a TMDB key (free account at themoviedb.org, Settings, API; paste the "API Read Access Token" or v3 key; "Check and save" tests the key before it is saved).
5. Optional, "Subtitle search": an OpenSubtitles account (opensubtitles.com, API consumer key plus username and password).
6. "Connect your TV": the TV app finds the server automatically and asks once for the **TV code** shown in Setup and on Home under "Connect a TV" (the API and the log call it the pairing PIN); "Get a new code" on Home makes a new one and disconnects every TV. Adding a folder or changing the TMDB key starts a check for new files by itself, and so does every start; "Check for new files" on Home (or "Rescan now" in the tray menu, or "Rescan" on the TV) starts one by hand.
7. If the TV does not find the server, type its address on the TV as `host:port` without `http://` (e.g. `192.168.1.20:8765`). The address is on Home, in Setup and under Help & logs.

The rest of the menu: "Library folders", "Needs a look" (titles TMDB could not place or was unsure about, matched by hand), "Missing episodes" (what has aired and is not on the PC), "Posters & subtitles" (the TMDB key and the OpenSubtitles account), "Settings" (start with Windows, keep awake, port, "Quit server") and "Help & logs" (addresses, versions, the activity log).

## Missing episodes

An episode of a TV show or anime counts as missing when TMDB lists it as aired (its air date is today or earlier), no file of it is on the disk, and it was not watched. Specials never count. The starting point is the first episode the show has ever had on the disk or in the history (the lowest season and episode, deleted ones included): nothing before it is listed, so a show you began at season 3 does not report seasons 1 and 2, and an episode you watched and then deleted is not missing. A show whose files do not line up with TMDB's numbering (an episode TMDB's list lacks, or a season it lacks) is left out rather than listed wrongly, and so is a show TMDB could not place. A show whose episodes were all watched and deleted still lists the episodes that aired since; a show deleted without anything watched is not listed.

The admin page lists them under "Missing episodes" in the menu: per show the count, the episodes as ranges (`S02E05–E08`) and when the newest one aired, with "Copy" (the list as text) and "Ignore". An ignored show moves to "Ignored shows" at the bottom, where "Watch again" brings it back. "Check now" starts a check at once: only the shows the list is about are asked, in each only the newest season and seasons with unaired or undated episodes are fetched again, and the answers can come from the server's 12-hour TMDB cache. The TV's show page has one line, for example "2 episodes not on the PC: S02E05–E06".

TMDB is asked by the server in the background, never when a page is opened: pages and the admin view read what is stored. A check runs after every scan and then every hour, and asks about a show only when it is due: a show still airing every 20 hours, one TMDB lists as Ended or Canceled every 7 days, a show never checked at once. Until the first check of a show nothing is listed for it. `GET /admin/api/missing` is the report, `POST /admin/api/missing/check` starts a check and `PUT /admin/api/missing/shows/:id` with `{ "ignored": true | false }` sets the ignore; `GET /api/shows/:id` carries the optional `missing { count, ranges }`.

## Keeping the computer awake

While the TV is using the server, the server keeps its computer from going to sleep. The rule: the computer is held awake while the last request that carried the paired TV's token is less than 15 minutes old. While playing, the TV reports progress every 30 seconds. While the player is on screen and paused, the TV app calls `GET /api/ping` every 5 minutes (not on the last frame after the end of a film: that is not a pause). So a pause is covered until the TV's screensaver (or standby) takes over: Android then stops the app, it sends nothing more, and the computer may sleep about 15 minutes later. That was seen on the Android TV 14 emulator, where the screensaver stopped a paused player and no ping came for the 11 minutes it was watched; a real TV may differ. From the background, in standby or on any other screen the app sends nothing either, and about 15 minutes after the last request the computer sleeps on its own timeout again. Only system sleep is held off; the display may turn off.

(The server also counts a stream response it is still reading from disk, but that lasts only seconds; it is not what covers a pause.)

On Windows the server calls `SetThreadExecutionState(ES_SYSTEM_REQUIRED)` every 30 seconds while holding. That only resets Windows' idle timer: no power setting is changed, and nothing has to be undone when the server quits or crashes. The call goes through `bun:ffi`. If that fails in the packaged exe, keep-awake does nothing and everything else works. Two log texts say so: at start, the warning `keep-awake: kernel32.dll could not be opened; the PC will not be kept awake` followed by `keep-awake: not available on this platform`; and later, the first time the server tries to hold the computer awake (so only after the TV has used the server), the warning `keep-awake: SetThreadExecutionState failed`. The second case still leaves `keep-awake: Windows idle timer reset` in the log from start, so that line alone is not proof that it works.

The setting is `keepAwake` in `config.json`, on by default. On the admin page it is under Settings, panel "Sleep", switch "Keep this computer awake while the TV is in use"; it takes effect without a restart, and the panel is shown only where keep-awake works (Windows). While holding, Home shows "Keeping this computer awake: the TV is using it". At start the server logs which case it is: `keep-awake: Windows idle timer reset` or `keep-awake: not available on this platform`.

## Updating the TV app

The exe carries the TV app. The TV checks when the app comes to the foreground, after connecting and when Settings opens, and on Home it shows "Update available" with the two versions and the buttons Later and Update (focus on Update). Later, BACK, cancelling, a failed download or install, or declining Android's confirmation all keep that dialog away for 20 hours, or until the app is closed and started again (the snooze is not stored); Settings keeps a row "Update to <version>" the whole time. A failed update says why in a toast: the download was incomplete, the TV has no free space, or the app on the TV is signed with a different key (uninstall it once and install it again from the computer). The first time, Android asks to allow Pixel Pantry to install apps ("Open settings", turn it on, BACK). Then the TV shows "Downloading… N %" and Android's own confirmation; on the Android TV 14 emulator it opens with Cancel focused, so press LEFT, then OK. After the install Android shows the TV's home screen and the updated app is opened from there. BACK on "Installing…" cancels. The address and the pairing survive an update. The log has `TV app in this build: 0.1.<N>` at start, and the admin page shows it under Help & logs.

## Security model

- The admin page (`/`, `/admin/*`) answers loopback connections only, and only with a `localhost` / `127.0.0.1` Host header (no DNS rebinding).
- The media API (`/api/*`) listens on all interfaces for the TV, but every route except `GET /api/info` and `POST /api/pair` needs the paired TV's token (`Authorization: Bearer`), and every request must name the server by IP, `.local` name or localhost. A web page visited on the LAN therefore cannot read or change anything: it cannot add the header without a CORS preflight (never granted), and a rebinding domain fails the Host check.
- `GET /api/app` and `GET /api/app/apk` (the TV app update) are served to the paired TV only (bearer token). The API is plain HTTP, so what stops another machine on the network from handing the TV a different app is Android itself: it installs an update only when it is signed with the same key as the installed app (the owner's release key, which is not in the repository). `GET /api/ping` does nothing but count as TV activity.
- Pairing: the TV sends the 6-digit PIN from the admin page once and gets a token tied to this server's `serverId`; five wrong PINs lock pairing for a minute. The secrets live in `data/config.json`, so protect that folder like any other file of your Windows account.
- Not covered: traffic is plain HTTP on the LAN, and whoever has the PIN or physical access to a paired TV has the same access as the TV.

Update by quitting the server and replacing the exe only; `data\` stays.

## Limitations

- Deleting from the app uses the Recycle Bin, which network shares and removable drives (USB disks, SD cards) do not have. For media on those drives the delete is refused with "Cannot move to Recycle Bin: <path> is on a network or removable drive" and nothing is deleted; remove the files in Explorer instead.

## Manual verification on Windows

The exe start, the upgrade over an older `data` folder, the keep-awake call and the app download were run in a Windows 11 VM on 2026-12-23 (results in `../docs/superpowers/notes/2026-10-26-server-deferred-findings.md`, owner checklist, item 8). The VM cannot sleep, so the last item below needs the real PC.

- [ ] Tray icon appears; menu has "Open admin page", "Rescan now", "Open log folder", "Quit" and each works
- [ ] Deleting a media file from the app sends it to the Recycle Bin
- [ ] Deleting a file on a USB drive or network share is refused with the "Cannot move to Recycle Bin" message and the file stays
- [ ] Firewall prompt appears on first run; allowing private networks lets the TV connect
- [ ] The server is visible via mDNS from the TV app (no manual address needed)
- [ ] `data\logs\server.log` is written; Quit stops the process
- [ ] The log has `TV app in this build: 0.1.<N>` and `keep-awake: Windows idle timer reset` at start, and after the TV has been used for a minute no `keep-awake:` warning (not `keep-awake: not available on this platform`, `keep-awake: kernel32.dll could not be opened...` or `keep-awake: SetThreadExecutionState failed`)
- [ ] With a short Windows sleep timeout: the PC stays up while the TV plays and while the player is paused on screen (with the TV's screensaver set to start later than the test: the screensaver ends the pings), and sleeps about 15 minutes plus the timeout after the TV leaves the player
