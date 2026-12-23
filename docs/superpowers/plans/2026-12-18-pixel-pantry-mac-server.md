# Pixel Pantry server for macOS Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `bun run package:mac` produces `Pixel Pantry.app`: the existing Bun server as a menu bar app that starts at login and keeps the Mac awake while the TV uses it, with the Windows build untouched.

**Architecture:** The bundle's main executable is the compiled Bun server. It spawns a small Swift menu bar helper that talks to it over the loopback admin API, exactly as the Windows exe spawns its PowerShell tray script. Every macOS piece is a platform branch beside the Windows one; no Windows branch is edited.

**Tech Stack:** Bun 1.3 + TypeScript (server, `bun test`), Swift/AppKit compiled with `swiftc` from the Command Line Tools (helper), bash (packaging), `codesign`, `caffeinate`, a LaunchAgent plist.

**Spec:** `docs/superpowers/specs/2026-12-18-pixel-pantry-mac-server-design.md`. Read it before starting; section numbers below refer to it.

**Correction, 2026-12-23 (owner):** the Mac build is for other people who have a Mac; the owner's own server stays the Windows PC (see the note at the top of the spec). Where a step below speaks of the owner's Mac or the owner's TV, read "the Mac this is built on" and "a TV". In the documentation task, the root `README.md` keeps "A Windows PC holds the media folders" as the main case and adds that the server can also be built for a Mac.

## Global Constraints

- **Windows is not changed.** Do not edit `server/scripts/package-win.sh`, `fetch-ffprobe-win.sh`, `publish-dist.sh`, `TRAY_SCRIPT`, or the `win32` branches of `tray.ts`, `autostart.ts`, `trash.ts`. The existing tests in `test/tray.test.ts`, `test/autostart.test.ts` and the win32 cases of `test/trash.test.ts` keep passing with their expectations unchanged; tests are only added.
- Apple Silicon (arm64) only. Ad-hoc signature only. Nothing is published to the `dist` branch.
- Fixed names: bundle `Pixel Pantry.app`, bundle id `app.pixelpantry.server`, executables `PixelPantry`, `PixelPantryMenu`, `ffprobe` in `Contents/MacOS/`, data folder `~/Library/Application Support/Pixel Pantry`, LaunchAgent `~/Library/LaunchAgents/app.pixelpantry.server.plist`.
- No data inside the app bundle.
- The config key `startWithWindows` keeps its name.
- UI and log text in English.
- Work on `main`, no branches or worktrees. **Other sessions commit to this same working tree.** Stage only the files a task names (never `git add -A` or `git add .`), re-read a file right before editing it, leave untracked files you did not create alone, and stop only processes you started.
- Port 8765 may be in use by someone else's dev server. Every check in this plan that starts a server uses a throwaway data folder whose `config.json` is `{"port": 18765}`.
- Test command: `cd server && bun test <file>`; full suite `cd server && bun test` (298 pass before this plan).

## Review Focus

Failure modes the spec implies that a person would hit; each has its test in the task named.

1. The app lives in a path with a space, `&` or `<` (the default `/Applications/Pixel Pantry.app` already has a space): the login entry must still be valid XML and point at the right app. Task 5.
2. A fresh macOS account has no `~/Library/LaunchAgents` folder: enabling start at login must create it, not fail. Task 5.
3. A stream that is aborted by the TV, or whose file read fails, must end "stream open" exactly once; a leak keeps the Mac awake forever. Task 9.
4. `caffeinate` exits or is killed while it should be holding: the next activity must start it again. Task 8.
5. A `config.json` written before this change has no `keepAwake`: it must load as on, and saving other settings must not drop it. Task 9.
6. The menu helper is missing or fails to start: the server must run without an icon, not crash. Task 2.

---

### Task 1: Data folder, ffprobe name and bundle path (`paths.ts`)

**Files:**
- Modify: `server/src/paths.ts`
- Test: `server/test/paths.test.ts` (new)

**Interfaces:**
- Produces:
  ```ts
  export interface PathsEnv {
    platform?: NodeJS.Platform;                    // default process.platform
    execPath?: string;                             // default process.execPath
    home?: string;                                 // default os.homedir()
    env?: Record<string, string | undefined>;      // default process.env
    exists?: (p: string) => boolean;               // default existsSync
  }
  export function isCompiled(execPath?: string): boolean;
  export function dataDir(e?: PathsEnv): string;
  export function resolveFfprobePath(e?: PathsEnv): string;
  /** `<X>.app` when execPath is `<X>.app/Contents/MacOS/<name>`, else null. */
  export function appBundlePath(execPath?: string): string | null;
  ```
  All existing call sites call these without arguments and keep working.

- [ ] **Step 1: Write the failing tests** in `server/test/paths.test.ts`

```ts
import { expect, test } from "bun:test";
import { appBundlePath, dataDir, isCompiled, resolveFfprobePath } from "../src/paths";

const APP = "/Applications/Pixel Pantry.app";
const MAC_EXE = `${APP}/Contents/MacOS/PixelPantry`;

test("isCompiled: anything but the bun binary", () => {
  expect(isCompiled("/opt/homebrew/bin/bun")).toBe(false);
  expect(isCompiled("C:/x/bun.exe")).toBe(false);
  expect(isCompiled(MAC_EXE)).toBe(true);
});

test("dataDir: the env override wins, the Mac app uses Application Support, Windows stays beside the exe", () => {
  expect(dataDir({ platform: "darwin", execPath: MAC_EXE, home: "/Users/t", env: { PANTRY_DATA_DIR: "/d" } })).toBe("/d");
  expect(dataDir({ platform: "darwin", execPath: MAC_EXE, home: "/Users/t", env: {} })).toBe(
    "/Users/t/Library/Application Support/Pixel Pantry",
  );
  expect(dataDir({ platform: "win32", execPath: "/pp/PixelPantry.exe", home: "/Users/t", env: {} })).toBe("/pp/data");
  // development: server/data, wherever the repo is
  expect(dataDir({ platform: "darwin", execPath: "/opt/homebrew/bin/bun", env: {} })).toEndWith("/server/data");
});

test("resolveFfprobePath: FFPROBE_PATH first, then beside the executable under the platform's name", () => {
  const exists = (p: string) => p === "/pp/ffprobe" || p === "/pp/ffprobe.exe";
  expect(resolveFfprobePath({ env: { FFPROBE_PATH: "/custom" }, exists })).toBe("/custom");
  expect(resolveFfprobePath({ platform: "darwin", execPath: "/pp/PixelPantry", env: {}, exists })).toBe("/pp/ffprobe");
  expect(resolveFfprobePath({ platform: "win32", execPath: "/pp/PixelPantry.exe", env: {}, exists })).toBe("/pp/ffprobe.exe");
});

test("appBundlePath", () => {
  expect(appBundlePath(MAC_EXE)).toBe(APP);
  expect(appBundlePath("/Users/t/Tom & Co/Pixel Pantry.app/Contents/MacOS/PixelPantry")).toBe("/Users/t/Tom & Co/Pixel Pantry.app");
  expect(appBundlePath("/opt/homebrew/bin/bun")).toBeNull();
  expect(appBundlePath("/x/Contents/MacOS/PixelPantry")).toBeNull();
});
```

- [ ] **Step 2: Run** `cd server && bun test test/paths.test.ts`. Expected: FAIL (`appBundlePath` is not exported).
- [ ] **Step 3: Implement** the four functions with the signatures above. `dataDir` order: `PANTRY_DATA_DIR`, then compiled + `darwin` → `join(home, "Library", "Application Support", "Pixel Pantry")`, then compiled → `data` beside the executable, else `server/data` as today. `resolveFfprobePath` keeps its fall-through to `ffprobe-static` and `"ffprobe"`.
- [ ] **Step 4: Run** `cd server && bun test`. Expected: all pass (298 + 4).
- [ ] **Step 5: Commit**

```bash
git add server/src/paths.ts server/test/paths.test.ts
git commit -m "feat(server): the Mac app keeps its data in Application Support and finds ffprobe beside itself"
```

---

### Task 2: The macOS branch of `startTray`

**Files:**
- Modify: `server/src/tray.ts` (add a branch; do not edit `TRAY_SCRIPT` or the win32 branch)
- Test: `server/test/tray.test.ts` (add tests only)

**Interfaces:**
- Produces: `export const MENU_HELPER = "PixelPantryMenu";` and two new optional fields on `TrayOptions`: `execPath?: string` (default `process.execPath`), `exists?: (p: string) => boolean` (default `existsSync`).
- Behaviour on `darwin`: the helper is `join(dirname(execPath), MENU_HELPER)`. When it does not exist, return null without logging (that is development). Otherwise spawn `[helper, "--port", String(port), "--data-dir", dataDir]` with stdout and stderr ignored, log `tray started`, and return `{ stop() }` with the same grace-then-kill as Windows. A throwing spawn logs `tray failed to start` and returns null.

- [ ] **Step 1: Add the failing tests**

```ts
test("startTray on darwin spawns the menu helper beside the executable", () => {
  const dir = tmpDir();
  const log = new Logger(join(dir, "server.log"));
  const spawned: string[][] = [];
  const spawn = ((cmd: string[]) => { spawned.push(cmd); return { kill() {} }; }) as unknown as typeof Bun.spawn;
  const execPath = "/Applications/Pixel Pantry.app/Contents/MacOS/PixelPantry";
  const tray = startTray(9000, log, { platform: "darwin", dataDir: dir, spawn, execPath, exists: () => true });
  expect(tray).not.toBeNull();
  expect(spawned).toEqual([
    ["/Applications/Pixel Pantry.app/Contents/MacOS/PixelPantryMenu", "--port", "9000", "--data-dir", dir],
  ]);
  expect(log.recent(1)[0]).toContain("tray started");
});

test("startTray on darwin without the helper, or with a failing spawn, returns null and the server goes on", () => {
  const dir = tmpDir();
  const log = new Logger(join(dir, "server.log"));
  const never = (() => { throw new Error("must not spawn"); }) as unknown as typeof Bun.spawn;
  expect(startTray(9000, log, { platform: "darwin", dataDir: dir, spawn: never, execPath: "/x/PixelPantry", exists: () => false })).toBeNull();
  const boom = (() => { throw new Error("EACCES"); }) as unknown as typeof Bun.spawn;
  expect(startTray(9000, log, { platform: "darwin", dataDir: dir, spawn: boom, execPath: "/x/PixelPantry", exists: () => true })).toBeNull();
  expect(log.recent(1)[0]).toContain("tray failed to start");
});

test("startTray returns null on linux", () => {
  expect(startTray(8765, new Logger(join(tmpDir(), "server.log")), { platform: "linux", dataDir: tmpDir() })).toBeNull();
});
```

- [ ] **Step 2: Run** `cd server && bun test test/tray.test.ts`. Expected: the first new test FAILS (null returned).
- [ ] **Step 3: Implement** the darwin branch. Update the doc comment of `startTray` ("Starts the tray icon on Windows and the menu bar icon in the Mac app; returns null elsewhere or if it cannot start").
- [ ] **Step 4: Run** `cd server && bun test test/tray.test.ts`. Expected: all pass, including the three pre-existing tests unmodified.
- [ ] **Step 5: Commit**

```bash
git add server/src/tray.ts server/test/tray.test.ts
git commit -m "feat(server): start the menu bar helper in the Mac app"
```

---

### Task 3: The Swift helper, the bundle and the skeleton check

This is the spec's recommended first proof of the process model. **If the check in Step 5 fails because a non-Cocoa main executable does not work as an `LSUIElement` app, stop and report; do not work around it** (the spec reconsiders approach B in that case).

**Files:**
- Create: `server/mac/PixelPantryMenu.swift`
- Create: `server/mac/Info.plist`
- Create: `server/scripts/package-mac.sh`
- Modify: `server/package.json` (add `"package:mac": "bash scripts/package-mac.sh"`)

**Interfaces:**
- Consumes: Task 1 (`dataDir` on the Mac), Task 2 (the server spawns `PixelPantryMenu --port <n> --data-dir <path>`).
- Produces: `server/dist/mac/Pixel Pantry.app` with `Contents/Info.plist`, `Contents/MacOS/PixelPantry`, `Contents/MacOS/PixelPantryMenu`. Task 4 adds `Contents/MacOS/ffprobe` to the script.

- [ ] **Step 1: Write `server/mac/Info.plist`** with exactly these values (plus `LSMinimumSystemVersion`, your choice, 13.0 or later):

| Key | Value |
|---|---|
| `CFBundleIdentifier` | `app.pixelpantry.server` |
| `CFBundleName`, `CFBundleDisplayName` | `Pixel Pantry` |
| `CFBundleExecutable` | `PixelPantry` |
| `CFBundlePackageType` | `APPL` |
| `CFBundleShortVersionString`, `CFBundleVersion` | `1.0`, `1` |
| `LSUIElement` | `true` |
| `NSLocalNetworkUsageDescription` | `Pixel Pantry announces itself on your home network so the TV can find it.` |
| `NSBonjourServices` | array with `_pixelpantry._tcp` |
| `NSAppleEventsUsageDescription` | `Pixel Pantry asks Finder to move files to the Trash when you delete them from the TV.` |
| `NSDocumentsFolderUsageDescription`, `NSDownloadsFolderUsageDescription`, `NSDesktopFolderUsageDescription` | `Pixel Pantry reads the library folders you added on its admin page.` |

Check: `plutil -lint server/mac/Info.plist` prints `OK`.

- [ ] **Step 2: Write `server/mac/PixelPantryMenu.swift`** (one file, AppKit, no dependencies). Behaviour, from spec section 2:
  - Arguments `--port <n>` and `--data-dir <path>`; exit 2 with a usage line on stderr when either is missing.
  - `NSApplication` with activation policy `.accessory`; one `NSStatusItem` whose button image is a template SF Symbol (`play.tv`, falling back to the text `PP` if the symbol is unavailable).
  - Menu, in this order: a disabled item `Pixel Pantry — port <n>`, separator, `Open admin page`, `Rescan now`, `Open log folder`, separator, `Quit`.
  - Open admin page: open `http://localhost:<n>/admin`. Rescan now: `POST http://localhost:<n>/admin/api/scan`, errors ignored. Open log folder: open `<data-dir>/logs`. Quit: `POST …/admin/api/quit`, then terminate.
  - Liveness: every 5 s `GET …/admin/api/status` with a 3 s timeout; after 3 consecutive failures remove the status item and exit 0.
  - Compile hint: Swift 6.4 is installed; `-swift-version 5` avoids strict-concurrency errors in a script-style file.

- [ ] **Step 3: Write `server/scripts/package-mac.sh`** in the style of `package-win.sh` (`set -euo pipefail`, `cd "$(dirname "$0")/.."`):
  1. Refuse to run unless `uname -s` is `Darwin` and `uname -m` is `arm64` (message on stderr, exit 1).
  2. `OUT="dist/mac/Pixel Pantry.app"`; remove it; create `Contents/MacOS`.
  3. `bun build --compile --minify ./src/index.ts --outfile "$OUT/Contents/MacOS/PixelPantry"`.
  4. `swiftc -O -swift-version 5 mac/PixelPantryMenu.swift -o "$OUT/Contents/MacOS/PixelPantryMenu"`.
  5. Copy `mac/Info.plist` to `Contents/Info.plist`.
  6. Sign ad hoc: each executable in `Contents/MacOS`, then the bundle. Measured on this machine: the freshly compiled Bun binary is unsigned and is killed at launch; `codesign --remove-signature` followed by `codesign --force --sign -` produced a binary that runs, while `codesign --force --sign -` alone on a `--target=bun-darwin-arm64` build failed with "invalid or unsupported format for signature". Find the sequence that passes step 7 and comment why in the script.
  7. `codesign --verify --deep --strict "$OUT"` must succeed, and every expected file must exist, else exit 1.

- [ ] **Step 4: Run** `cd server && bun run package:mac`. Expected: exit 0 and the three files listed.

- [ ] **Step 5: Skeleton check** (uses a throwaway data folder and port 18765):

```bash
D=$(mktemp -d); echo '{"port": 18765}' > "$D/config.json"
open -n --env PANTRY_DATA_DIR="$D" "server/dist/mac/Pixel Pantry.app"
sleep 4
curl -s -o /dev/null -w '%{http_code}\n' http://localhost:18765/admin        # expect 200
pgrep -f "PixelPantryMenu --port 18765" >/dev/null && echo helper-running   # expect helper-running
curl -s -X POST http://localhost:18765/admin/api/quit >/dev/null; sleep 3
pgrep -f "PixelPantryMenu --port 18765" >/dev/null || echo helper-gone      # expect helper-gone
curl -s -o /dev/null -m 2 http://localhost:18765/admin || echo server-gone  # expect server-gone
grep -c "tray started" "$D/logs/server.log"                                 # expect 1
```

Also start the helper alone against a dead port and confirm it exits by itself: `"server/dist/mac/Pixel Pantry.app/Contents/MacOS/PixelPantryMenu" --port 59999 --data-dir "$D"; echo $?` prints `0` within about 20 s.

`-n` starts a new instance even when an installed Pixel Pantry is already running. If `open --env` is not available, note it and start the bundle's executable directly with the environment variable for this check only.

No app icon is made in this plan: the spec accepts the generic icon for the first version.

- [ ] **Step 6: Commit**

```bash
git add server/mac/PixelPantryMenu.swift server/mac/Info.plist server/scripts/package-mac.sh server/package.json
git commit -m "build(mac): package the server as Pixel Pantry.app with a menu bar helper"
```

---

### Task 4: A current ffprobe in the bundle

**Files:**
- Create: `server/scripts/fetch-ffprobe-mac.sh`
- Modify: `server/scripts/package-mac.sh`

**Interfaces:**
- Consumes: Task 1 (`resolveFfprobePath` finds `ffprobe` beside the executable).
- Produces: `Contents/MacOS/ffprobe` in the bundle; usage `bash scripts/fetch-ffprobe-mac.sh <output path>`.

- [ ] **Step 1: Choose the download source.** Requirements (spec section 5): arm64, a current FFmpeg release line (not 4.4), runs alone. Candidates named by the spec, neither verified: ffmpeg.martin-riedl.de, osxexperts.net. Read the candidate's download page to find a stable URL for the latest release build of `ffprobe`. Record the source and why in the script's header comment, as `fetch-ffprobe-win.sh` does.
- [ ] **Step 2: Write the script** mirroring `fetch-ffprobe-win.sh`: cache in `dist/cache/`, `curl -z` refresh, `FFPROBE_MAC_URL` override, unpack if the download is an archive, `chmod +x`, fail when the output is missing or empty. Then verify and fail otherwise:
  - `file "$OUT"` contains `arm64`.
  - `otool -L "$OUT"` lists nothing outside `/usr/lib/` and `/System/`.
  - `"$OUT" -version` exits 0; print its first line.
- [ ] **Step 3: Call it from `package-mac.sh`** before the signing step with `"$OUT/Contents/MacOS/ffprobe"`, and add `ffprobe` to the expected-files check.
- [ ] **Step 4: Run** `cd server && bun run package:mac && "dist/mac/Pixel Pantry.app/Contents/MacOS/ffprobe" -version | head -1`. Expected: an `ffprobe version` line with a major version of 7 or later, and `codesign --verify --deep --strict` still passing.
- [ ] **Step 5: Commit**

```bash
git add server/scripts/fetch-ffprobe-mac.sh server/scripts/package-mac.sh
git commit -m "build(mac): ship a current static ffprobe in the app"
```

---

### Task 5: Start at login (LaunchAgent)

**Files:**
- Modify: `server/src/autostart.ts` (add a branch; the win32 path is not edited)
- Test: `server/test/autostart.test.ts` (add tests only)

**Interfaces:**
- Consumes: `appBundlePath` from Task 1.
- Produces:
  ```ts
  export const LAUNCH_AGENT_LABEL = "app.pixelpantry.server";
  export function launchAgentPath(home: string): string;      // <home>/Library/LaunchAgents/app.pixelpantry.server.plist
  export function launchAgentPlist(appPath: string): string;  // the plist XML
  ```
  `AutostartEnv` gains `home?: string` (default `os.homedir()`), `env?: Record<string, string | undefined>` (default `process.env`) and `files?: { write(path: string, text: string): void; remove(path: string): void }` (default: `write` creates the parent folder then writes; `remove` ignores a missing file).
- `applyAutostart` on `darwin` when compiled: `env.PANTRY_DATA_DIR` set → return false silently (an instance pointed at another data folder is a test instance, like the checks in this plan, and must not take over or remove the owner's login entry). `appBundlePath(execPath)` null → return false silently. Path contains `/AppTranslocation/` → `log.warn("start at login: skipped, the app is running from a temporary copy; move Pixel Pantry.app to /Applications and start it from there")`, return false. Enabled → write the plist, `log.info("start at login: enabled", { app })`. Disabled → remove it, `log.info("start at login: disabled")`. A throwing write or remove → `log.warn("start at login: update failed", …)`, return false.
- The plist: `Label` = the label, `ProgramArguments` = `/usr/bin/open`, `-g`, the app path, `RunAtLoad` = true. `&`, `<` and `>` in the path are XML-escaped.

- [ ] **Step 1: Add the failing tests**

```ts
const APP = "/Applications/Pixel Pantry.app";
const MAC_EXE = `${APP}/Contents/MacOS/PixelPantry`;

test("launchAgentPlist opens the app at login and survives awkward paths", () => {
  const xml = launchAgentPlist("/Users/t/Tom & <Co>/Pixel Pantry.app");
  expect(xml).toContain("<key>Label</key>");
  expect(xml).toContain("<string>app.pixelpantry.server</string>");
  expect(xml).toContain("<string>/usr/bin/open</string>");
  expect(xml).toContain("<string>-g</string>");
  expect(xml).toContain("<string>/Users/t/Tom &amp; &lt;Co&gt;/Pixel Pantry.app</string>");
  expect(xml).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/);
});

test.if(process.platform === "darwin")("launchAgentPlist is a plist macOS accepts", async () => {
  const file = join(tmpDir(), "a.plist");
  await Bun.write(file, launchAgentPlist("/Users/t/Tom & <Co>/Pixel Pantry.app"));
  expect(Bun.spawnSync(["plutil", "-lint", file]).exitCode).toBe(0);
});

test("applyAutostart on darwin writes and removes the LaunchAgent, creating its folder", async () => {
  const log = new Logger(join(tmpDir(), "server.log"));
  const home = tmpDir(); // has no Library/LaunchAgents
  const env = { platform: "darwin" as const, compiled: true, execPath: MAC_EXE, home, env: {} };
  expect(await applyAutostart(true, log, env)).toBe(true);
  const file = launchAgentPath(home);
  expect(file).toBe(join(home, "Library", "LaunchAgents", "app.pixelpantry.server.plist"));
  expect(readFileSync(file, "utf8")).toBe(launchAgentPlist(APP));
  expect(log.recent(1)[0]).toContain("start at login: enabled");
  expect(await applyAutostart(false, log, env)).toBe(true);
  expect(existsSync(file)).toBe(false);
  expect(await applyAutostart(false, log, env)).toBe(true); // removing twice is fine
});

test("applyAutostart on darwin does nothing outside an app bundle, in development, for a test instance and under translocation", async () => {
  const log = new Logger(join(tmpDir(), "server.log"));
  const home = tmpDir();
  const base = { platform: "darwin" as const, home, env: {} };
  expect(await applyAutostart(true, log, { ...base, compiled: false, execPath: MAC_EXE })).toBe(false);
  expect(await applyAutostart(true, log, { ...base, compiled: true, execPath: MAC_EXE, env: { PANTRY_DATA_DIR: "/tmp/x" } })).toBe(false);
  expect(await applyAutostart(true, log, { ...base, compiled: true, execPath: "/usr/local/bin/PixelPantry" })).toBe(false);
  const moved = "/private/var/folders/ab/T/AppTranslocation/1234/d/Pixel Pantry.app/Contents/MacOS/PixelPantry";
  expect(await applyAutostart(true, log, { ...base, compiled: true, execPath: moved })).toBe(false);
  expect(log.recent(1)[0]).toContain("move Pixel Pantry.app to /Applications");
  expect(existsSync(launchAgentPath(home))).toBe(false);
});

test("applyAutostart on darwin logs a failing write and returns false", async () => {
  const log = new Logger(join(tmpDir(), "server.log"));
  const files = { write() { throw new Error("EROFS"); }, remove() {} };
  expect(await applyAutostart(true, log, { platform: "darwin", compiled: true, execPath: MAC_EXE, home: tmpDir(), env: {}, files })).toBe(false);
  expect(log.recent(1)[0]).toContain("EROFS");
});
```

(Add `existsSync`, `readFileSync` from `node:fs` and the new names to the test file's imports.)

- [ ] **Step 2: Run** `cd server && bun test test/autostart.test.ts`. Expected: the new tests FAIL (`launchAgentPlist` is not exported).
- [ ] **Step 3: Implement.** Update the doc comment of `applyAutostart` to describe both platforms.
- [ ] **Step 4: Run** `cd server && bun test test/autostart.test.ts`. Expected: all pass, including the five pre-existing tests unmodified.
- [ ] **Step 5: Commit**

```bash
git add server/src/autostart.ts server/test/autostart.test.ts
git commit -m "feat(server): the Mac app starts at login through a LaunchAgent"
```

---

### Task 6: `platform` in status, the setting's label, and the first-start admin page

**Before starting, check whether the admin redesign has landed** (`git log --oneline -- server/src/http/admin/index.html`, and whether `/admin/api/status` already returns `platform`). If `platform` exists, skip Steps 1–3. If the page was redesigned, make the label change of Step 4 in the redesigned page (it may already be there: the redesign's spec says "labelled 'Start at login' when `platform` is `darwin`"; then skip Step 4).

**Files:**
- Modify: `server/src/http/routes/admin.ts` (status)
- Modify: `server/src/http/admin/index.html` (label)
- Create: `server/src/firstRun.ts`
- Modify: `server/src/index.ts`
- Test: `server/test/http/admin.test.ts` (add), `server/test/firstRun.test.ts` (new)

**Interfaces:**
- Produces: `status.platform: string` (`process.platform`), and
  ```ts
  /** The Mac app opens its admin page by itself until a library folder exists. */
  export function shouldOpenAdmin(e: { platform: string; compiled: boolean; libraryCount: number }): boolean;
  export function openAdminPage(port: number, log: Logger, spawn?: typeof Bun.spawn): void; // /usr/bin/open http://localhost:<port>/admin; never throws
  ```

- [ ] **Step 1: Add the failing status test** to the existing status tests in `test/http/admin.test.ts`, using that file's own request helper: the JSON of `GET /admin/api/status` has `platform` equal to `process.platform`.
- [ ] **Step 2: Run** `cd server && bun test test/http/admin.test.ts`. Expected: the new test FAILS.
- [ ] **Step 3: Add `platform: process.platform`** to the status object. Run again: PASS.
- [ ] **Step 4: Label.** In `index.html` give the autostart label's text its own element (`<span id="autostart-label">Start with Windows</span>`) and, where the page handles a status response, set it to `Start at login` when `status.platform === "darwin"` and leave it otherwise. The page has no JS tests; check by hand with `PANTRY_DATA_DIR=$(mktemp -d) bun run dev` after writing `{"port": 18765}` into that folder's `config.json`, then `curl -s http://localhost:18765/admin | grep -c autostart-label` prints `1`; stop the dev server you started.
- [ ] **Step 5: Write the failing tests** in `server/test/firstRun.test.ts`

```ts
import { expect, test } from "bun:test";
import { join } from "node:path";
import { openAdminPage, shouldOpenAdmin } from "../src/firstRun";
import { Logger } from "../src/log";
import { tmpDir } from "./helpers";

test("only the Mac app with no library opens the admin page by itself", () => {
  expect(shouldOpenAdmin({ platform: "darwin", compiled: true, libraryCount: 0 })).toBe(true);
  expect(shouldOpenAdmin({ platform: "darwin", compiled: true, libraryCount: 1 })).toBe(false);
  expect(shouldOpenAdmin({ platform: "darwin", compiled: false, libraryCount: 0 })).toBe(false);
  expect(shouldOpenAdmin({ platform: "win32", compiled: true, libraryCount: 0 })).toBe(false);
});

test("openAdminPage runs open with the admin URL and swallows a failure", () => {
  const log = new Logger(join(tmpDir(), "server.log"));
  const calls: string[][] = [];
  openAdminPage(9000, log, ((cmd: string[]) => { calls.push(cmd); return {}; }) as unknown as typeof Bun.spawn);
  expect(calls).toEqual([["/usr/bin/open", "http://localhost:9000/admin"]]);
  openAdminPage(9000, log, (() => { throw new Error("ENOENT open"); }) as unknown as typeof Bun.spawn);
  expect(log.recent(1)[0]).toContain("ENOENT open");
});
```

- [ ] **Step 6: Run** `cd server && bun test test/firstRun.test.ts` (FAIL), implement `firstRun.ts`, run again (PASS).
- [ ] **Step 7: Call it from `index.ts`** after the tray is started: `if (shouldOpenAdmin({ platform: process.platform, compiled: isCompiled(), libraryCount: deps.config().libraries.length })) openAdminPage(port, log);`
- [ ] **Step 8: Run** `cd server && bun test`. Expected: all pass.
- [ ] **Step 9: Commit**

```bash
git add server/src/http/routes/admin.ts server/src/http/admin/index.html server/src/firstRun.ts server/src/index.ts server/test/http/admin.test.ts server/test/firstRun.test.ts
git commit -m "feat(server): the Mac app says 'Start at login' and opens its admin page until a library is set"
```

---

### Task 7: File names from a Mac, and a readable permission error

**Files:**
- Modify: `server/src/library/parse.ts` (`parseVideoPath`)
- Modify: `server/src/config.ts` (`folderKey`, `libraryConflict`)
- Modify: `server/src/library/scanner.ts` (the `catch` that sets `lastError`, about line 145)
- Test: `server/test/parse.test.ts`, `server/test/config.test.ts`, `server/test/scanner.test.ts` (add to each)

**Interfaces:**
- Produces:
  ```ts
  // config.ts: third parameter added, default process.platform
  export function libraryConflict(candidate: Library, others: Library[], platform?: NodeJS.Platform): string | null;
  // scanner.ts
  export function scanErrorMessage(err: unknown, platform?: NodeJS.Platform): string;
  ```
- `scanErrorMessage`: on `darwin`, for an error whose `code` is `EPERM` or `EACCES` and that has a `path`, return exactly
  `macOS has not allowed Pixel Pantry to read <path>. Allow it in System Settings → Privacy & Security → Files and Folders, then rescan.`
  In every other case return what `message(err)` returns today.

- [ ] **Step 1: Add the failing tests**

```ts
// parse.test.ts
test("a decomposed (NFD) name from a Mac volume parses like its composed form", () => {
  const nfc = "tv/Pok\u00e9mon/Season 1/Pok\u00e9mon S01E02.mkv";
  const nfd = nfc.normalize("NFD");
  expect(nfd).not.toBe(nfc);
  const parsed = parseVideoPath(nfd, "tv");
  expect(parsed).not.toBeNull();
  expect(parsed).toEqual(parseVideoPath(nfc, "tv"));
  expect(JSON.stringify(parsed)).not.toContain("\u0301");
});

// config.test.ts
test("library folders differing only in case conflict on macOS and Windows, not on Linux", () => {
  const a = { id: "lib-aaaaaaaa", path: "/Users/t/Movies/TV", category: "tv" as const };
  const b = { id: "lib-bbbbbbbb", path: "/users/t/movies/tv", category: "anime" as const };
  expect(libraryConflict(b, [a], "darwin")).not.toBeNull();
  expect(libraryConflict(b, [a], "win32")).not.toBeNull();
  expect(libraryConflict(b, [a], "linux")).toBeNull();
});

// scanner.test.ts
test("a refused folder permission reads as a sentence on macOS and is unchanged elsewhere", () => {
  const err = Object.assign(new Error("EPERM: operation not permitted, scandir '/Users/t/Documents/TV'"), {
    code: "EPERM",
    path: "/Users/t/Documents/TV",
  });
  expect(scanErrorMessage(err, "darwin")).toBe(
    "macOS has not allowed Pixel Pantry to read /Users/t/Documents/TV. Allow it in System Settings → Privacy & Security → Files and Folders, then rescan.",
  );
  expect(scanErrorMessage(err, "win32")).toBe(err.message);
  expect(scanErrorMessage(new Error("disk on fire"), "darwin")).toBe("disk on fire");
  expect(scanErrorMessage("plain", "darwin")).toBe("plain");
});
```

- [ ] **Step 2: Run** `cd server && bun test test/parse.test.ts test/config.test.ts test/scanner.test.ts`. Expected: the three new tests FAIL.
- [ ] **Step 3: Implement.** `parseVideoPath` normalizes its `relPath` argument to NFC before anything else (stored `rel_path` values are not touched: they come from `walk.ts`). `folderKey` lowercases on `win32` and `darwin`. The scanner's catch uses `scanErrorMessage(err)`.
- [ ] **Step 4: Run** `cd server && bun test`. Expected: all pass.
- [ ] **Step 5: Commit**

```bash
git add server/src/library/parse.ts server/src/config.ts server/src/library/scanner.ts server/test/parse.test.ts server/test/config.test.ts server/test/scanner.test.ts
git commit -m "feat(server): Mac file names (NFC, case) and a readable error when macOS refuses a library folder"
```

---

### Task 8: The keep-awake tracker and the macOS backend

**Before starting, check whether the other design's keep-awake has landed**: `git log --oneline -- server/src | grep -i awake` and `grep -rn -i "keepAwake" server/src`. Spec section "Coordination with designs written the same day" decides what to do:
- **Not there** (expected): build this task and Task 9 as written.
- **There**: do not build a second tracker. Add to the existing one (a) a macOS backend that runs `caffeinate`, with the `caffeinateBackend` tests below, and (b) the "an open stream also counts" condition with the stream tests of Task 9; keep its names. Report the mapping you chose in the commit message.

**Files:**
- Create: `server/src/keepAwake.ts`
- Test: `server/test/keepAwake.test.ts` (new)

**Interfaces:**
- Produces:
  ```ts
  export const KEEP_AWAKE_WINDOW_MS = 15 * 60_000;

  /** Holds off system sleep. Both calls are idempotent. */
  export interface AwakeBackend { hold(): void; release(): void; }

  export interface KeepAwakeOptions {
    backend: AwakeBackend;
    enabled: () => boolean;                               // the keepAwake setting
    now?: () => number;                                   // default Date.now
    setTimer?: (fn: () => void, ms: number) => unknown;   // default setTimeout, unref'd
    clearTimer?: (t: unknown) => void;                    // default clearTimeout
  }

  export class KeepAwake {
    constructor(opts: KeepAwakeOptions);
    /** A request with the paired TV's token arrived. */
    activity(): void;
    /** A stream response started. The returned function ends it; calling it again does nothing. */
    streamOpened(): () => void;
    /** Re-evaluates now, e.g. after the setting changed. */
    refresh(): void;
    /** Releases for good; later calls do nothing. */
    stop(): void;
    holding(): boolean;
  }

  /** `caffeinate -i -w <pid>`: no idle sleep while it runs, and it ends with the server. */
  export function caffeinateBackend(pid: number, spawn?: typeof Bun.spawn): AwakeBackend;
  /** The backend for this platform, or null where there is none (everything but macOS today). */
  export function backendFor(platform: string, pid: number): AwakeBackend | null;
  ```
- The rule: hold while `enabled()` and not stopped and (a stream is open, or the last `activity()` is less than `KEEP_AWAKE_WINDOW_MS` old). One timer, set for the moment the window ends, re-evaluates.
- `caffeinateBackend`: `hold()` spawns `["/usr/bin/caffeinate", "-i", "-w", String(pid)]` (stdio ignored) unless its child is still alive; a child that has exited (its `exited` promise resolved) counts as gone. `release()` kills the child. A throwing spawn is swallowed: keep-awake must never break a request.

- [ ] **Step 1: Write the failing tests** in `server/test/keepAwake.test.ts`

```ts
import { expect, test } from "bun:test";
import { backendFor, caffeinateBackend, KEEP_AWAKE_WINDOW_MS, KeepAwake } from "../src/keepAwake";

function rig(enabled = true) {
  let t = 1_000_000;
  let on = enabled;
  const calls: string[] = [];
  const timers: { fn: () => void; at: number }[] = [];
  const ka = new KeepAwake({
    backend: { hold: () => calls.push("hold"), release: () => calls.push("release") },
    enabled: () => on,
    now: () => t,
    setTimer: (fn, ms) => { const x = { fn, at: t + ms }; timers.push(x); return x; },
    clearTimer: (x) => { const i = timers.indexOf(x as never); if (i >= 0) timers.splice(i, 1); },
  });
  /** Moves the clock and fires due timers in order. */
  const advance = (ms: number) => {
    const end = t + ms;
    for (;;) {
      const due = timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      timers.splice(timers.indexOf(due), 1);
      t = due.at;
      due.fn();
    }
    t = end;
  };
  return { ka, calls, advance, setEnabled: (v: boolean) => { on = v; } };
}

test("activity holds for 15 minutes after the last request", () => {
  const { ka, calls, advance } = rig();
  expect(ka.holding()).toBe(false);
  ka.activity();
  expect(ka.holding()).toBe(true);
  advance(10 * 60_000);
  ka.activity(); // extends
  advance(KEEP_AWAKE_WINDOW_MS - 1);
  expect(ka.holding()).toBe(true);
  advance(1);
  expect(ka.holding()).toBe(false);
  expect(calls).toEqual(["hold", "release"]);
});

test("an open stream holds past the window and its end starts nothing new", () => {
  const { ka, calls, advance } = rig();
  ka.activity();
  const close = ka.streamOpened();
  advance(3 * KEEP_AWAKE_WINDOW_MS);
  expect(ka.holding()).toBe(true);
  close();
  close(); // a second call must not count twice
  expect(ka.holding()).toBe(false);
  expect(calls).toEqual(["hold", "release"]);
});

test("two streams: held until both have ended", () => {
  const { ka, advance } = rig();
  const a = ka.streamOpened();
  const b = ka.streamOpened();
  advance(2 * KEEP_AWAKE_WINDOW_MS);
  a(); a();
  expect(ka.holding()).toBe(true);
  b();
  expect(ka.holding()).toBe(false);
});

test("the setting: off never holds, turning it off releases at once, turning it on within the window holds", () => {
  const { ka, calls, setEnabled } = rig(false);
  ka.activity();
  expect(calls).toEqual([]);
  setEnabled(true); ka.refresh();
  expect(calls).toEqual(["hold"]);
  setEnabled(false); ka.refresh();
  expect(calls).toEqual(["hold", "release"]);
});

test("stop releases and nothing holds afterwards", () => {
  const { ka, calls } = rig();
  ka.activity();
  ka.stop();
  ka.activity();
  ka.streamOpened();
  expect(calls).toEqual(["hold", "release"]);
  expect(ka.holding()).toBe(false);
});

test("caffeinateBackend runs caffeinate once per hold, and again when it died", async () => {
  const spawned: string[][] = [];
  const kids: { killed: boolean; die: () => void }[] = [];
  const spawn = ((cmd: string[]) => {
    spawned.push(cmd);
    let die = () => {};
    const kid = { killed: false, die: () => die(), exited: new Promise<number>((r) => { die = () => r(0); }), kill() { kid.killed = true; die(); } };
    kids.push(kid);
    return kid;
  }) as unknown as typeof Bun.spawn;
  const b = caffeinateBackend(4242, spawn);
  b.hold();
  b.hold();
  expect(spawned).toEqual([["/usr/bin/caffeinate", "-i", "-w", "4242"]]);
  kids[0]!.die(); // killed from outside
  await Bun.sleep(0);
  b.hold();
  expect(spawned.length).toBe(2);
  b.release();
  expect(kids[1]!.killed).toBe(true);
  b.release(); // idempotent
});

test("caffeinateBackend swallows a failing spawn", () => {
  const b = caffeinateBackend(1, (() => { throw new Error("ENOENT"); }) as unknown as typeof Bun.spawn);
  expect(() => b.hold()).not.toThrow();
  expect(() => b.release()).not.toThrow();
});

test("backendFor: macOS only", () => {
  expect(backendFor("darwin", 1)).not.toBeNull();
  expect(backendFor("win32", 1)).toBeNull();
  expect(backendFor("linux", 1)).toBeNull();
});
```

- [ ] **Step 2: Run** `cd server && bun test test/keepAwake.test.ts`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement `keepAwake.ts`** to the interface and rule above.
- [ ] **Step 4: Run** `cd server && bun test test/keepAwake.test.ts`. Expected: 8 pass.
- [ ] **Step 5: Commit**

```bash
git add server/src/keepAwake.ts server/test/keepAwake.test.ts
git commit -m "feat(server): a keep-awake tracker with a caffeinate backend for macOS"
```

---

### Task 9: Wire keep-awake in: the setting, the API guard, the stream route

**Files:**
- Modify: `server/src/config.ts` (`Config`, `DEFAULT_CONFIG`, `loadConfig`)
- Modify: `server/src/http/routes/admin.ts` (`maskedConfig`, `mergeConfig`, status)
- Modify: `server/src/http/admin/index.html` (checkbox)
- Modify: `server/src/http/deps.ts`, `server/src/http/auth.ts`, `server/src/http/routes/stream.ts`
- Modify: `server/src/server.ts`, `server/src/index.ts`
- Test: `server/test/config.test.ts`, `server/test/http/admin.test.ts`, `server/test/http/auth.test.ts`, `server/test/http/stream.test.ts` (add to each)

**Interfaces:**
- Consumes: Task 8 (`KeepAwake`, `backendFor`).
- Produces:
  - `Config.keepAwake: boolean`, default `true`; loaded like `startWithWindows` (a non-boolean or missing value is the default); accepted by `PUT /admin/api/config` with the error `keepAwake must be a boolean`; returned by `GET /admin/api/config`.
  - `status.keepAwakeSupported: boolean` (true when `deps.keepAwake` is set).
  - `Deps.keepAwake?: { activity(): void; streamOpened(): () => void }` (optional, so existing test deps need no change).
  - `buildDeps` takes an optional `keepAwake` of that shape and passes it through.
- `apiGuard` calls `deps.keepAwake?.activity()` after the token check has passed. The public routes (`GET /api/info`, `POST /api/pair`) and refused requests do not count.
- The stream route calls `deps.keepAwake?.streamOpened()` only when it is about to send a body (not for `HEAD`, 416, 404 or an empty file) and ends it on the read stream's `close` event, which Node emits once after end, error or destroy.
- `index.ts`: when `backendFor(process.platform, process.pid)` is not null, create `new KeepAwake({ backend, enabled: () => deps.config().keepAwake })` before `buildDeps` (it reads `deps` lazily, like `quit`), pass it to `buildDeps`, call `refresh()` from `onConfigSaved` and `stop()` first in `quit()`.
- Admin page: a checkbox `Keep this Mac awake while the TV is in use` bound to `keepAwake`, in the settings form after the autostart checkbox, hidden unless `status.keepAwakeSupported` is true. On Windows it therefore does not appear and the page is unchanged. If the admin redesign has landed, add the switch in its settings area under the same rule.

- [ ] **Step 1: Add the failing tests**

```ts
// config.test.ts — use the file's existing way of writing a config file and calling loadConfig
test("keepAwake defaults to on for a config written before it existed, and loads when set", () => {
  // a config.json without the key → loadConfig(...).keepAwake === true
  // {"keepAwake": false} → false;  {"keepAwake": "no"} → true
});

// http/admin.test.ts — use the file's existing helpers for GET/PUT /admin/api/config
test("keepAwake is read, saved and validated through the admin config API; other saves keep it", async () => {
  // GET config → keepAwake true
  // PUT { keepAwake: false } → 200, deps.config().keepAwake === false
  // PUT { port: 9001 } → deps.config().keepAwake still false
  // PUT { keepAwake: "yes" } → 400 with error "keepAwake must be a boolean"
});
test("status says whether keep-awake exists on this platform", async () => {
  // makeDeps() → keepAwakeSupported false; makeDeps({ keepAwake: fake }) → true
});

// http/auth.test.ts
test("only a request with the paired TV's token counts as TV activity", async () => {
  let n = 0;
  const deps = makeDeps({ keepAwake: { activity: () => { n++; }, streamOpened: () => () => {} } });
  const app = buildApp(deps);
  await raw(app, "/api/info");                                              // public
  await raw(app, "/api/shows", { headers: { Authorization: "Bearer wrong" } }); // refused
  expect(n).toBe(0);
  await raw(app, "/api/shows", { headers: { Authorization: `Bearer ${TEST_TOKEN}` } });
  expect(n).toBe(1);
});

// http/stream.test.ts
function counting() {
  let opened = 0, closed = 0;
  return {
    keepAwake: { activity() {}, streamOpened: () => { opened++; let done = false; return () => { if (!done) { done = true; closed++; } }; } },
    counts: () => ({ opened, closed }),
  };
}
const settle = () => Bun.sleep(50);

test("a stream that is read to the end is opened and closed once", async () => {
  // setup with makeDeps({ keepAwake }); GET full file; await res.arrayBuffer(); await settle()
  // expect counts() toEqual { opened: 1, closed: 1 }
});
test("a stream the TV abandons is closed once", async () => {
  // GET; const reader = res.body!.getReader(); await reader.read(); await reader.cancel(); await settle()
  // expect counts() toEqual { opened: 1, closed: 1 }
});
test("a stream whose file disappears mid-way is closed once", async () => {
  // a file larger than one 1 MB chunk; GET; read one chunk; truncate or delete the file; drain or cancel; await settle()
  // expect counts().closed toBe(1)
});
test("HEAD, an unsatisfiable range and a missing file open nothing", async () => {
  // HEAD → 200; Range "bytes=99999-" → 416; setup(ext, write=false) → 404
  // expect counts() toEqual { opened: 0, closed: 0 }
});
```

The commented bodies name the assertions; write them with each file's existing helpers (`makeDeps`, `raw`, `setup`, `get`). `setup` in `stream.test.ts` needs a way to pass deps overrides: add an optional third parameter. If the route used by `/api/shows` above is named differently, use any token-protected `GET`.

- [ ] **Step 2: Run** the four test files. Expected: the new tests FAIL.
- [ ] **Step 3: Implement** config, admin routes, guard, stream hook, `buildDeps`, `index.ts`, and the checkbox.
- [ ] **Step 4: Run** `cd server && bun test`. Expected: all pass.
- [ ] **Step 5: Check on the Mac** that the assertion really appears and goes away with the stream (throwaway data folder, port 18765; `KEEP_AWAKE_WINDOW_MS` is not shortened, so this checks the stream half):

```bash
cd server && bun run package:mac
D=$(mktemp -d); mkdir "$D/media"
# one (empty) library, so the first-start rule of Task 6 does not open a browser tab
echo "{\"port\": 18765, \"libraries\": [{\"id\": \"lib-00000001\", \"path\": \"$D/media\", \"category\": \"movies\"}]}" > "$D/config.json"
open -n --env PANTRY_DATA_DIR="$D" "dist/mac/Pixel Pantry.app"; sleep 4
TOKEN=$(python3 -c "import json;print(json.load(open('$D/config.json'))['auth']['clientToken'])")
pgrep -f "caffeinate -i -w" >/dev/null || echo not-holding            # expect not-holding
curl -s -H "Authorization: Bearer $TOKEN" http://localhost:18765/api/info >/dev/null
curl -s -o /dev/null -H "Authorization: Bearer $TOKEN" http://localhost:18765/api/shows
pgrep -fl "caffeinate -i -w"                                           # expect one line with the server's pid
pmset -g assertions | grep -c "caffeinate"                             # expect 1 or more
curl -s -X POST http://localhost:18765/admin/api/quit >/dev/null; sleep 3
pgrep -f "caffeinate -i -w" >/dev/null || echo released                # expect released
```

- [ ] **Step 6: Commit**

```bash
git add server/src/config.ts server/src/http/routes/admin.ts server/src/http/admin/index.html server/src/http/deps.ts server/src/http/auth.ts server/src/http/routes/stream.ts server/src/server.ts server/src/index.ts server/test/config.test.ts server/test/http/admin.test.ts server/test/http/auth.test.ts server/test/http/stream.test.ts
git commit -m "feat(server): the Mac stays awake while the TV is using the server"
```

---

### Task 10: Docs, the full check, and the owner's checklist

**Files:**
- Modify: `server/README.md`, `README.md`

- [ ] **Step 1: `server/README.md`**: add a "macOS" section after the Windows ones covering, from the spec: building (`bun run package:mac`, Apple Silicon, needs the Xcode Command Line Tools), installing (drag `dist/mac/Pixel Pantry.app` to `/Applications`, double-click), what the first start does (admin page opens, the permission prompts and what each is for), start at login and the keep-awake setting, where the data is (`~/Library/Application Support/Pixel Pantry`), updating (Quit from the menu, replace the app, start it; macOS asks for the folder permissions again because the build is ad-hoc signed), moving a TV from the Windows server to the Mac (enter the Mac's address and the PIN once on the TV), keep libraries on the internal disk (and why: the two gaps in the spec's non-goals), and the manual verification checklist of spec section 13 as checkboxes. Update the first paragraph, which says the tray icon is Windows-only.
- [ ] **Step 2: Root `README.md`**: say the server also runs on macOS, built from source, with a link to the new section; adjust the "A Windows PC holds the media folders" sentence and the repository-layout row accordingly. Leave the Windows download section as it is.
- [ ] **Step 3: Full check.**

```bash
cd server && bun test                       # all pass
bun run package:mac                         # exit 0
bun run package:win && ls dist/win          # PixelPantry.exe, ffprobe.exe, README.txt, "Start Pixel Pantry.vbs"
git diff --stat 04bca19 -- scripts/package-win.sh scripts/fetch-ffprobe-win.sh scripts/publish-dist.sh   # no output
```

- [ ] **Step 4: Commit**

```bash
git add server/README.md README.md
git commit -m "docs: the macOS server (build, install, permissions, moving the TV over)"
```

- [ ] **Step 5: Hand over to the owner** the items only a person at the Mac, the TV and the Windows VM can check: the whole checklist of spec section 13. State plainly which items were verified by this plan's automated checks (server and helper start and stop, quit, helper exits when the server is gone, the assertion appears and is released) and which were not (the icon and each menu click as seen on screen, logout/login, the permission prompts, the TV finding and pairing with the Mac, delete to Trash, the TV in standby, the Windows exe in the VM).
