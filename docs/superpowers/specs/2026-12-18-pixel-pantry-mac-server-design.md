# Pixel Pantry server for macOS — design

Date: 2026-12-18
Status: approved by the owner 2026-12-18

Correction, 2026-12-23 (owner): the Mac build is for other people who have a
Mac, so that they can use Pixel Pantry too. The owner's own server stays the
Windows PC. The text below has been changed where it said the Mac replaces the
PC. Not revisited in the light of this: the non-goal "no public download; the
app is built on the Mac that runs it", which means a person with a Mac builds
it from source.

## Intent

The owner wants the Pixel Pantry server to run on a Mac too, for people who have
a Mac instead of a Windows PC, the same way it is used on Windows: turn the
computer on, turn the TV on, start watching from the TV. Nothing about the Mac
should need attention in between.

On the Mac the server must be a real application: `Pixel Pantry.app`, started
by double-click, no terminal window, a menu bar icon with the same menu as the
Windows tray icon, and it starts by itself at login.

A Mac server is its own, clean installation; it does not take over from a
Windows PC, and the owner's own server stays the Windows PC. The library is
scanned afresh, watch history starts from zero, and the TV is paired with the
Mac once. The media folders are taken to be on the Mac's internal disk.

The Windows build stays. It must keep working exactly as it does today.

## Goals

- `bun run package:mac`, run on a Mac, produces `dist/mac/Pixel Pantry.app`.
  Dragged to `/Applications` and double-clicked, the server runs and a menu bar
  icon appears. No terminal window, no Dock icon.
- The menu bar icon offers what the Windows tray offers: open the admin page,
  rescan now, open the log folder, quit.
- The app starts at login, controlled by the existing "start with the
  computer" setting (on by default).
- The Mac does not fall asleep under a TV that is using the server.
- The macOS permission prompts the app triggers carry a sentence that says
  why, and a refused permission shows up as a readable error on the admin
  page, not as an empty library.
- The TV app needs no change. A TV that has never paired finds the Mac server
  by itself. A TV that is already paired with another server (a Windows one, say)
  ignores any other server (`ServerResolver.kt`), so there the Mac's address
  and the PIN are entered once on the TV; after that it reconnects by itself.

## Non-goals

- Developer ID signing, notarization, or a public download. The app is built on
  the Mac that runs it (ad-hoc signature). `publish-dist.sh` and the `dist`
  branch stay Windows-only.
- Intel or universal builds. Apple Silicon (arm64) only.
- Moving an existing Windows installation's `data` folder to the Mac. (It is
  plausible, since `rel_path` starts with a library id, not a drive path, but
  it is not designed or verified here.)
- One TV switching between the Windows server and the Mac server. Each switch
  means entering the address and PIN again; nothing is built to smooth that.
- Libraries on external or network volumes. Two things are knowingly missing
  for them: nothing rescans when a volume that was absent at start is mounted
  later, and nothing stops Finder from deleting permanently on a volume
  without a Trash (the Windows side refuses such deletes). The README says
  that libraries belong on the internal disk.
- Waking a sleeping Mac from the TV, or running with the lid closed.
- Keep-awake on Windows.
- Auto-update, a Mac player client, Linux packaging.

## Anti-goals

- Any change to how the Windows exe behaves or to what `package-win.sh` and
  `publish-dist.sh` produce. The existing Windows-specific tests
  (`tray.test.ts`, `autostart.test.ts`, the win32 cases of `trash.test.ts`)
  keep passing with their expectations unchanged.
- A second implementation of the server's lifecycle (start, shutdown, crash
  handling) in Swift.
- Data stored inside the app bundle: replacing the app must never touch the
  database, settings or artwork.

## Constraints and measured facts

- Dev machine: macOS 26.6, arm64, Bun 1.3.12, Swift 6.4 from the Command Line
  Tools. There is no full Xcode, so the helper is built with `swiftc` (or
  SwiftPM), not an Xcode project.
- `bun build --compile` on this Mac produces an **unsigned** arm64 binary that
  macOS kills at launch (exit 137). After `codesign --remove-signature` and
  `codesign --force --sign -` the same binary ran correctly: admin page
  answered 200, mDNS advertised, SIGTERM shut it down cleanly. An earlier
  attempt (built with `--target=bun-darwin-arm64`, signed with only
  `codesign --force --sign -`) failed with "invalid or unsupported format for
  signature"; which of the two differences mattered was not isolated.
- All 298 server tests pass on macOS today.
- The admin API (`/admin/*`) is loopback-only and needs no token, so a local
  helper can call `http://localhost:<port>/admin/api/...` directly, as the
  Windows tray script does.
- The config key `startWithWindows` is stored in existing `config.json` files
  and is part of the admin API. It keeps its name.
- BtbN's FFmpeg builds, the source of the Windows `ffprobe.exe`, are not
  published for macOS (to the author's knowledge; not re-verified).

## Approaches

**A. The server is the app's main program; the icon is a small Swift helper
(chosen).** The bundle's executable is the compiled Bun server. On start it
spawns a menu bar helper that talks to it over the loopback admin API and
exits by itself when the server is gone. This is the Windows architecture
(server + PowerShell tray script) with Swift in place of PowerShell: one place
owns the lifecycle, the Windows code is not touched, and the Swift part stays
small enough to verify by hand. Cost: two processes; the bundle's main
executable is not a Cocoa program.

**B. A Swift menu bar app is the main program and runs the server as a
child.** More conventional for macOS, and the icon and the app are one thing.
Rejected because start, shutdown and crash handling would exist twice (once in
TypeScript for Windows, once in untested Swift for the Mac) and would drift.

**C. No compiled helper: a status item from `osascript`/JXA, or a third-party
tray package.** Rejected: the scripted status item is fragile, and the tray
packages ship someone else's prebuilt binary.

The owner left the choice of approach to the author; A is the author's call.

## Design

Everything below is the author's proposal unless marked otherwise.

### 1. The bundle

```
Pixel Pantry.app/
  Contents/
    Info.plist
    MacOS/
      PixelPantry        compiled Bun server (CFBundleExecutable)
      PixelPantryMenu    Swift menu bar helper
      ffprobe            static ffprobe
    Resources/
      AppIcon.icns       optional, see "Left to the builder"
```

`Info.plist`: bundle identifier `app.pixelpantry.server`, name "Pixel Pantry",
`LSUIElement` true (no Dock icon, no app menu), plus the usage strings in
section 9.

Starting the app twice does nothing the second time: LaunchServices does not
start a second instance, and a server started by any other route already exits
with "Port … already in use".

### 2. The menu bar helper

A single-file Swift program, `server/mac/PixelPantryMenu.swift` (path is a
suggestion), with two arguments: `--port <n>` and `--data-dir <path>`.

What the owner sees when clicking the icon:

```
 Pixel Pantry — port 8765        (greyed, not clickable)
 ─────────────────────────
 Open admin page
 Rescan now
 Open log folder
 ─────────────────────────
 Quit
```

- Icon: a monochrome template image so it follows light/dark menu bars; an SF
  Symbol such as `play.tv` is enough.
- Open admin page: opens `http://localhost:<port>/admin` in the default browser.
- Rescan now: `POST /admin/api/scan`; failures are ignored.
- Open log folder: opens `<data-dir>/logs` in Finder.
- Quit: `POST /admin/api/quit`, then the helper exits.
- Liveness: every 5 s `GET /admin/api/status` with a 3 s timeout; after 3
  consecutive failures the helper removes the icon and exits. These are the
  Windows script's numbers.

The helper holds no state and makes no decisions about the server. If it
crashes the server keeps running without an icon, as on Windows; it is not
restarted.

### 3. `tray.ts`

`startTray` gains a macOS branch beside the Windows one. On `darwin` it starts
`PixelPantryMenu` from the directory of `process.execPath` with the two
arguments, and returns the same `{ stop() }` shape with the same
grace-then-kill behaviour. It returns null when the helper is not there (which
is the case in development), and logs "tray started" / "tray failed to start"
as today. The Windows branch and `TRAY_SCRIPT` are not edited.

### 4. Data folder

For the compiled app on macOS the data folder is
`~/Library/Application Support/Pixel Pantry` (database, `config.json`,
`images/`, `logs/`). `PANTRY_DATA_DIR` still overrides it. Windows (beside the
exe) and development (`server/data`) are unchanged.

### 5. ffprobe

`resolveFfprobePath` looks beside the executable for `ffprobe.exe` on Windows
and `ffprobe` elsewhere; the rest of its order (`FFPROBE_PATH` first,
`ffprobe-static`, then `PATH`) is unchanged.

`scripts/fetch-ffprobe-mac.sh` fetches a current static arm64 `ffprobe` into
`dist/cache/` and copies it into the bundle, mirroring
`fetch-ffprobe-win.sh` (cache, `-z` refresh, environment overrides for the URL,
fail when the result is missing or empty). Requirements for the source: a
current FFmpeg release line (not the 2021 build `ffprobe-static` ships), arm64,
and it runs alone (`otool -L` shows only system libraries). Which site is used
is left to the builder; ffmpeg.martin-riedl.de and osxexperts.net are known
candidates, neither verified by the author.

### 6. Start at login

`applyAutostart` gains a macOS branch; the Windows branch is not edited.

- Enabled: write `~/Library/LaunchAgents/app.pixelpantry.server.plist` with
  `RunAtLoad` true and `ProgramArguments` = `/usr/bin/open`, `-g`, `<path of
  the .app>`. Launching through `open` makes a login start identical to a
  double-click (same single-instance rule, same identity for permission
  prompts).
- Disabled: delete that file.
- The app path is derived from `process.execPath`
  (`…/Pixel Pantry.app/Contents/MacOS/PixelPantry`). It is rewritten at every
  start, so the entry follows the app when it is moved, as on Windows.
- No-op in development, when `PANTRY_DATA_DIR` is set (a test instance must
  not take over or remove the owner's login entry; added with the plan), when
  the executable is not inside a `.app`, and when
  the path contains `/AppTranslocation/` (macOS runs a quarantined app from a
  temporary read-only copy; a login entry pointing there would be dead). The
  translocation case logs a warning that says to move the app to
  `/Applications`.
- Never throws; failures are logged, as today.

The setting keeps the key `startWithWindows`. The admin page labels it "Start
with Windows" on Windows and "Start at login" on macOS; for that,
`/admin/api/status` gains a `platform` field (`process.platform`).

### 7. Keeping the Mac awake

A Mac left alone goes to sleep, and the stream dies with it. While a TV is
using the server, the server holds a "no idle sleep" assertion.

- "Using" means either of: an `/api` request with a valid token arrived in the
  last 10 minutes (covers browsing and playing: the TV reports progress every
  30 s while playing), or a stream response is still open. The second covers a
  long pause: a paused player sends nothing after its one progress report, but
  keeps its stream connection open (`idleTimeout: 0` in `index.ts` exists for
  this), and a pause must not cost the owner a walk to the Mac. (Author's
  call, added after the builder check.)
- While that holds, one `caffeinate -i -w <server pid>` child is running; when
  no stream is open and 10 minutes have passed without a request it is
  stopped. `-w` ends it if the server dies. It is also stopped on quit.
- Counting open streams means the stream route reports when a response starts
  and when it ends (finished, aborted or errored); every start must be matched
  by exactly one end, or the Mac never sleeps again.
- macOS only; on other platforms the module does nothing.
- No setting. Display sleep is not prevented (`-i`, not `-d`).
- The state machine (a request or a stream starts it, requests extend it, an
  open stream holds it, the timeout stops it once no stream is open, quit
  stops it) takes its spawn function, clock and timer by injection so it is
  unit-tested without spawning anything.

### 8. First start

The compiled Mac app opens the admin page in the default browser at start when
no library folder is configured yet. A bare menu bar icon is easy to miss; this
puts the owner where the next step is. Once a library exists it never opens by
itself.

### 9. Permissions

macOS asks the owner for consent in several places. Each prompt must show a
reason, so `Info.plist` carries a usage string for each:

- Local network (`NSLocalNetworkUsageDescription`): announcing the server to
  the TV.
- Controlling Finder (`NSAppleEventsUsageDescription`): "delete from the TV"
  moves files to the Trash through Finder (`trash.ts` already does this on
  macOS and is not changed).
- Library folders in Documents, Downloads or Desktop (the three
  `NS…FolderUsageDescription` keys for those).

When the scanner cannot read a library folder because access was refused
(`EPERM`/`EACCES`), the scan error shown on the admin page names the folder and
says where to allow it (System Settings → Privacy & Security → Files and
Folders). Today's wording for other scan errors is unchanged.

With an ad-hoc signature macOS ties these grants to the exact build, so a
rebuilt app asks again. That is accepted and goes in the README.

### 10. Discovery

mDNS advertising stays on `bonjour-service`, unchanged. It ran on this Mac
from a terminal; inside the app it will trigger the Local Network prompt, and
it shares UDP 5353 with the system's own responder. Whether a real TV finds
the Mac server is a verification item (section 13). If it does not work
reliably, the fallback is to advertise on macOS through the system responder
(`/usr/bin/dns-sd -R "Pixel Pantry" _pixelpantry._tcp local <port>
version=1` as a child process); that is not built unless verification fails.

### 11. File names

- Names read from disk are normalized to NFC before they reach the title
  parser. macOS volumes can return decomposed names ("e" + combining accent),
  which would otherwise go to TMDB search in that form. `rel_path` values are
  not normalized (they must keep matching the disk). Windows names are already
  NFC, so nothing changes there.
- The library-path comparison in `config.ts` that lowercases on Windows does
  the same on macOS, whose volumes are case-insensitive by default.

### 12. Packaging and docs

`scripts/package-mac.sh` (`bun run package:mac`):

1. Refuses to run unless on macOS arm64.
2. Compiles the server into `Contents/MacOS/PixelPantry`.
3. Compiles the Swift helper into `Contents/MacOS/PixelPantryMenu`.
4. Fetches ffprobe into `Contents/MacOS/ffprobe`.
5. Writes `Info.plist`.
6. Signs ad hoc (each executable, then the bundle) and checks the result with
   `codesign --verify`.
7. Fails if any expected file is missing, like `package-win.sh`.

`package-win.sh`, `fetch-ffprobe-win.sh` and `publish-dist.sh` are not edited.

Updating the app: quit from the menu, replace the app in `/Applications`,
start it. The data folder is elsewhere and stays.

Docs: `server/README.md` gets a macOS section (build, first run, the
permission prompts, updating, where the data is, the verification checklist);
the root `README.md` says the server also runs on macOS and is built from
source there. The macOS section includes moving a TV from the Windows server to
the Mac (address and PIN once) and says to keep libraries on the internal disk.

### 13. Verification

Unit tests (Bun) for every new piece of TypeScript logic: the LaunchAgent
plist text and the app-path derivation including the no-op cases, the macOS
branch of `startTray` (arguments, null when the helper is absent), the data
folder and ffprobe path resolution, the keep-awake state machine, NFC
normalization, the readable permission error.

The Swift helper is not unit-tested; it is covered by this manual checklist on
the Mac, which also covers what only the real system can show:

- [ ] Double-click: no terminal, no Dock icon, menu bar icon appears.
- [ ] First start with no libraries opens the admin page.
- [ ] Each menu item works; Quit stops the server and the icon disappears.
- [ ] Killing the server process makes the icon disappear within ~20 s.
- [ ] Double-clicking the app again starts no second server.
- [ ] After logout/login the app is running; with the setting off it is not.
- [ ] A library folder inside Documents or Downloads: the prompt names Pixel
      Pantry and shows the reason; refusing it gives the readable error on the
      admin page.
- [ ] On a TV paired with a Windows server: entering the Mac's address and the
      PIN once connects it, a file plays, and after the TV app is restarted it
      reconnects to the Mac by itself. (If the owner's TV is used for this, it
      has to be pointed at the Windows server and paired again afterwards; the
      emulator is the easier stand-in.)
- [ ] A TV app with cleared data finds the Mac server by itself (emulator or
      the real TV).
- [ ] Delete from the TV puts the file in the Trash.
- [ ] `pmset -g assertions` shows the assertion while the TV is in use and not
      10 minutes after it stops; with the TV in standby it is released.
- [ ] On Windows (the UTM VM): the exe built from the same commit still starts,
      shows its tray icon and keeps its Run entry.

## Coordination with designs written the same day

Added after approval; found when the spec was committed. Two other designs,
both drafts, touch the same code. None of them is built yet, and the order in
which the three land is not fixed, so each shared piece is built by whichever
lands first and reused by the others.

- **Admin page redesign** (`2026-12-18-admin-redesign-design.md`). It already
  refers to this design: `status.platform` and the "Start at login" label are
  the same field and the same wording there. If the redesign has landed, the
  label change of section 6 is made in the redesigned page, not the old one.
  It also records an in-memory "last seen" time on every authenticated `/api`
  request, which is the same signal section 7 uses.
- **TV app self-update and keeping the PC awake**
  (`2026-12-18-app-self-update-and-keep-awake-design.md`). It adds keep-awake
  on Windows with its own rule: awake while the last authenticated `/api`
  request is under 15 minutes old, a `keepAwake` setting (default on) with a
  checkbox, and a line in the admin status. Section 7 here says 10 minutes,
  an open stream also counts, and no setting.

  There must be one activity tracker and one rule, with a backend per
  platform (`caffeinate` on macOS, the Windows call there). Until the owner
  says otherwise the reconciled rule is: that design's 15 minutes and its
  `keepAwake` setting, plus this design's "an open stream also counts". If
  that design is built first, this one adds the macOS backend and the
  open-stream condition to its tracker; if this one is built first, it builds
  the tracker with the reconciled rule and the setting, and that design adds
  the Windows backend. The open-stream condition then also applies on Windows
  once its backend exists; that is the one place where this design reaches
  into Windows behaviour, and it is the owner's to veto.

## Left to the builder

- The order of work. Recommended first step: a skeleton bundle (Bun server as
  main executable, helper showing an icon, ad-hoc signed, launched by
  double-click) to prove the process model before the rest is built. If a
  non-Cocoa main executable turns out not to work as an `LSUIElement` app,
  stop and bring that back; approach B would then be reconsidered.
- The exact `codesign` sequence that yields a bundle that launches.
- The ffprobe download source, within section 5's requirements.
- Minimum macOS version, the Swift code's structure, compiler flags.
- The app icon. Deriving one from the TV app's launcher art is welcome; the
  generic icon is acceptable for the first version (the app has no Dock icon).
- How the keep-awake hook is wired into the HTTP app (middleware or otherwise),
  as long as only token-valid `/api` requests count.

## Risks

- The Local Network prompt and two mDNS responders on one host (section 10).
- Permission grants for a login-started app: the design assumes that starting
  through `open` gives the same identity as a double-click.
- A TV in standby may keep polling, or keep a paused stream's connection open,
  and hold the Mac awake; the checklist catches it. The fixes would be to
  count only stream and progress requests, and to cap how long an open stream
  with no progress reports counts.
