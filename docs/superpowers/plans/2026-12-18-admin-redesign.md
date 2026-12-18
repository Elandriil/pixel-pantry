# Admin Page Redesign Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rebuild the server's admin page as a dark, amber sidebar app with a guided first-run setup, so a person who is not a programmer can set up and look after Pixel Pantry.

**Architecture:** Five small server additions come first (setup-done flag, paired-TV state, posters in search, TMDB key check, folder browser), each with tests. The new page is then built beside the old one at `/admin/new` from four source files embedded as text and served as one HTML document; the last task switches `/admin` over and deletes the old page, so `main` never loses a feature in between.

**Tech Stack:** Bun, TypeScript, Hono, `bun:test`; the page is plain HTML, CSS and JavaScript with no framework, no build step and no dependencies.

**Spec:** `docs/superpowers/specs/2026-12-18-admin-redesign-design.md`. Read it before any task; this plan argues from it and does not repeat its view descriptions.

## Global Constraints

- All commands run from `server/`. A task is done when `bun test` and `bunx tsc --noEmit` both pass.
- Work on `main`, no branches. Other sessions commit to this repo at the same time: stage only the files your task names (`git add <paths>`, never `-A` or `.`), and do not touch files this plan does not name.
- Everything under `/admin` stays loopback-only with the Host check (`loopbackOnly` in `routes/admin.ts`). Nothing under `/api` changes except what Task 2 names.
- Page colours: background `#0E0F13`, surface `#13151B`, accent `#E5A50A`, text `#E8E8EA`, secondary text `#9A9CA6`, text on accent `#0E0F13`. Dark only.
- Page fonts: `"Segoe UI Variable Text", "Segoe UI", system-ui, -apple-system, sans-serif`; a monospace system stack for the PIN and the log. No web font, no icon font, no external request except poster images from `https://image.tmdb.org`.
- No framework, no build step, no new dependency.
- The page never calls `alert`, `confirm` or `prompt`, and never assigns `innerHTML` / `outerHTML` or calls `insertAdjacentHTML`: file names, titles, paths, log lines and server messages are untrusted text and go in through `textContent`.
- English only. Outside the Settings and Help & logs views the words "API key", "TMDB id", "port", "unmatched" and "scan phase" do not appear. "TMDB" and "OpenSubtitles" may appear as service names.
- Every action of the old page keeps a place: rescan, quit, reset pairing, add / change / remove folders, port, both services' fields, start-with-Windows, match a title, keep a low-confidence match, read the log.
- Text contrast at least 4.5:1, visible focus ring, `prefers-reduced-motion` respected.
- Commit messages follow the repo's style: `feat(server): <what it does, in plain words>`.

## Review Focus

1. **A file or folder name that contains markup** (`<img src=x onerror=…>.mkv`, `Tom & Jerry`, a quote). It must show as text everywhere: Needs a look, Home, folder rows, the folder browser, the log, error messages. Pinned in Task 6 (the static guard and the `posterUrl` test) and in the browser checks of Tasks 8 and 9.
2. **The server stops answering** (quit from the tray, restart after a port change, PC asleep). The page says "Can't reach the server", keeps what it showed, and recovers by itself when the server is back; it never stacks poll timers. Pinned in Task 6 (the `statusLine` test and the browser check).
3. **A folder that cannot be opened** in the folder browser (unplugged drive, no permission, a file's path pasted). The dialog shows why in plain words and stays usable. Pinned in Task 5 and Task 8.
4. **Saving one field of a service keeps the others** (changing the OpenSubtitles username must not wipe or overwrite the stored password or key). Pinned in Task 6 (the `secretChanged` test) and Task 9 (the browser check).
5. **The config file cannot be written** when the server records that a TV paired. The TV's request must still succeed. Pinned in Task 2.

---

## File Map

| File | Responsibility |
|---|---|
| `server/src/config.ts` | gains `setupDone` and `auth.pairedAt` |
| `server/src/http/auth.ts` | records pairing time and last-seen time (`TvPresence`) |
| `server/src/http/deps.ts`, `server/src/server.ts`, `server/test/http/helpers.ts` | carry `presence` |
| `server/src/metadata/tmdb.ts` | `posterPath` in search results, `checkKey` |
| `server/src/fs/folders.ts` (new) | lists sub-folders for the folder browser |
| `server/src/http/routes/admin.ts` | new endpoints, new status fields, serves the composed page |
| `server/src/http/admin/page.html` (new, becomes `index.html` in Task 11) | document skeleton with three placeholders |
| `server/src/http/admin/admin.css` (new) | all styles |
| `server/src/http/admin/logic.js` (new) | pure functions, no DOM; the only page code unit tests can run |
| `server/src/http/admin/admin.js` (new) | everything that touches the DOM or the network |
| `server/src/http/admin/logic.d.ts`, `admin.d.ts`, `css.d.ts` (new) | type declarations so the text imports type-check |
| `server/test/admin-logic.test.ts`, `server/test/folders.test.ts` (new) | tests |

The spec names three page files; `logic.js` is a fourth so that page rules can be unit-tested without a browser (the spec leaves how to the builder).

## Running the page for browser checks (Tasks 6 to 11)

```bash
mkdir -p "$SCRATCH/admin-data" && echo '{"port": 8799}' > "$SCRATCH/admin-data/config.json"
PANTRY_DATA_DIR="$SCRATCH/admin-data" bun run src/index.ts   # from server/, in the background
```

`$SCRATCH` is any empty temporary folder outside the repo. Open `http://localhost:8799/admin/new`. Stop the server you started (by its process id) when the check is done. A fresh data folder has no library, no TMDB key and no paired TV.

- To pair a "TV": `curl -s -X POST http://localhost:8799/api/pair -H 'Content-Type: application/json' -d '{"pin":"<PIN from the page>"}'`.
- States the dev server cannot produce on its own (a scan in progress, unrecognised and unsure titles, search results with posters, a missing folder, `platform: "darwin"`) are produced by wrapping `window.fetch` from the browser's script console so that chosen `/admin/api/...` paths answer canned JSON in the shapes given in the Interfaces blocks below. No test hook is added to the page for this.
- Use the browser automation available in the session. If a task's implementer has none, it reports the browser steps as not run, and the session owner runs them before the task is accepted.

---

### Task 1: The server remembers that setup is done

**Files:**
- Modify: `server/src/config.ts`, `server/src/http/routes/admin.ts`, `server/test/http/helpers.ts`
- Test: `server/test/config.test.ts`, `server/test/http/admin.test.ts`

**Interfaces:**
- Produces: `Config.setupDone: boolean` (`DEFAULT_CONFIG.setupDone === false`); `POST /admin/api/setup/done` answers `{ ok: true }`; `GET /admin/api/status` gains `setupDone: boolean` and `platform: string` (`process.platform`); `GET /admin/api/config` includes `setupDone`.

- [ ] **Step 1: Write the failing tests**

`config.test.ts`, test `"setupDone is read from the file; without it, a config with a library folder counts as done"`. Using the file's existing temp-file pattern, assert `loadConfig(p).setupDone` for these file contents:

| File content | Expected |
|---|---|
| `{}` | `false` |
| `{ "libraries": [{ "id": "lib-00000001", "path": "/m", "category": "tv" }] }` | `true` |
| `{ "mediaRoot": "/m" }` (pre-library config) | `true` |
| `{ "setupDone": false, "libraries": [ …same… ] }` | `false` |
| `{ "setupDone": true }` | `true` |
| `{ "setupDone": "yes" }` | `false` |

`admin.test.ts`, test `"setup/done latches: nothing sets it back"`: status `setupDone` is `false`; `POST /admin/api/setup/done` answers 200 `{ ok: true }`; status is `true`; a second POST is 200 and still `true`; `PUT /admin/api/config` with `{ setupDone: false, libraries: [] }` answers 200 and status is still `true`; `POST /admin/api/pairing/reset` leaves it `true`. Also assert `status.platform === process.platform`, and that a non-loopback caller gets 403 on `setup/done`.

- [ ] **Step 2: Run them and see them fail**

Run: `bun test test/config.test.ts test/http/admin.test.ts`
Expected: the two new tests FAIL (`setupDone` is undefined; `setup/done` answers 404).

- [ ] **Step 3: Implement**

`config.ts`: add the field to `Config` and `DEFAULT_CONFIG`; in `loadConfig`, `setupDone` is the file's value when it is a boolean, otherwise `libraries.length > 0` (computed after the legacy `mediaRoot` migration). `routes/admin.ts`: `mergeConfig` copies `old.setupDone` (the PUT can never change it); `maskedConfig` passes it through; add the POST route and the two status fields. If `status.platform` already exists when you start (the macOS work adds the same field), keep it and only add the assertion.

- [ ] **Step 4: Run the suite and the type check**

Run: `bun test && bunx tsc --noEmit`
Expected: all pass, no type errors.

- [ ] **Step 5: Commit**

```bash
git add src/config.ts src/http/routes/admin.ts test/http/helpers.ts test/config.test.ts test/http/admin.test.ts
git commit -m "feat(server): the server remembers that first-run setup is done"
```

---

### Task 2: The server knows whether a TV has paired

**Files:**
- Modify: `server/src/config.ts`, `server/src/http/auth.ts`, `server/src/http/deps.ts`, `server/src/server.ts`, `server/src/http/routes/admin.ts`, `server/test/http/helpers.ts`
- Test: `server/test/config.test.ts`, `server/test/http/auth.test.ts`, `server/test/http/admin.test.ts`

**Interfaces:**
- Produces: `AuthConfig.pairedAt: number | null` (default `null`); in `auth.ts`, `export class TvPresence { lastSeenAt: number | null; seen(at: number): void; reset(): void }`; `Deps.presence: TvPresence` (one instance per server, also built in `makeDeps`); status gains `tvPaired: boolean` (`auth.pairedAt !== null`) and `tvLastSeenAt: number | null`.

- [ ] **Step 1: Write the failing tests**

`config.test.ts`, `"pairedAt is read as a number, defaults to null, and a new pairing clears it"`: a file with `auth.pairedAt: 1700000000000` loads as that number; missing or a string loads as `null`; `ensureAuth` keeps it; `newPairing({ …, auth: { …, pairedAt: 5 } }).auth.pairedAt` is `null`.

`auth.test.ts`:
- `"a successful pair records when it happened"`: wrong PIN leaves `deps.config().auth.pairedAt` `null`; the right PIN sets it to `NOW`.
- `"an authenticated request marks the TV as seen, and as paired on a config from before pairedAt"`: with `pairedAt` `null`, `GET /api/home` with the token gives `deps.presence.lastSeenAt === NOW` and `pairedAt === NOW`; after `deps.setNow(NOW + 5000)` and a second request, `lastSeenAt === NOW + 5000` and `pairedAt` is still `NOW`. A 401 request and the public `GET /api/info` change neither.
- `"a config that cannot be saved does not fail the TV's request"` (Review Focus 5): `makeDeps({ saveConfig: () => { throw new Error("disk full"); } })`; `GET /api/home` is still 200 and `presence.lastSeenAt === NOW`.

`admin.test.ts`, `"status says whether a TV has paired and when it was last seen"`: initially `tvPaired: false, tvLastSeenAt: null`; after a pair and one authenticated `/api/home`, `tvPaired: true, tvLastSeenAt: NOW`; after `POST /admin/api/pairing/reset`, `tvPaired: false, tvLastSeenAt: null`.

- [ ] **Step 2: Run them and see them fail**

Run: `bun test test/config.test.ts test/http/auth.test.ts test/http/admin.test.ts`
Expected: the new tests FAIL.

- [ ] **Step 3: Implement**

`POST /api/pair` success saves the config with `pairedAt: deps.now()`. In `apiGuard`, after the token check passes on a non-public route: `deps.presence.seen(deps.now())`, and when `pairedAt` is `null`, save the config with `pairedAt: deps.now()` inside a try/catch that logs a warning and lets the request continue. `pairing/reset` also calls `deps.presence.reset()`. `mergeConfig` copies `old.auth` as it does today, so `pairedAt` is not settable through the config PUT.

- [ ] **Step 4: Run the suite and the type check**

Run: `bun test && bunx tsc --noEmit`
Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add src/config.ts src/http/auth.ts src/http/deps.ts src/server.ts src/http/routes/admin.ts test/http/helpers.ts test/config.test.ts test/http/auth.test.ts test/http/admin.test.ts
git commit -m "feat(server): status says whether a TV has paired and when it was last seen"
```

---

### Task 3: Posters in TMDB search results and in unsure matches

**Files:**
- Modify: `server/src/metadata/tmdb.ts`, `server/src/http/routes/admin.ts`
- Test: `server/test/tmdb.test.ts`, `server/test/http/admin.test.ts`; add `posterPath: null` to the existing `TmdbSearchResult` literals in `test/matcher.test.ts`, `test/scanner.test.ts`, `test/tmdb.test.ts`, `test/http/admin.test.ts`

**Interfaces:**
- Produces: `TmdbSearchResult.posterPath: string | null` (TMDB's `poster_path`; empty or missing becomes `null`). Each entry of `GET /admin/api/unmatched` (`shows` and `movies`) gains `posterPath: string | null`: the row's `poster_path` when the entry is a low-confidence match, otherwise `null`.

- [ ] **Step 1: Write the failing tests**

`tmdb.test.ts`, `"search results carry the poster path, null when TMDB has none"`: a TV search body with `poster_path: "/abc.jpg"` on the first result and none on the second gives `posterPath` `"/abc.jpg"` and `null`; the same for a movie search.

`admin.test.ts`: in `"unmatched lists shows and movies without a tmdb id, not hidden"` the `none` object gains `posterPath: null`. In `"unmatched also lists low-confidence matches, flagged"` seed `poster_path: "/frieren.jpg"` through `updateShowMeta` and `"/spirited.jpg"` through `updateItemMeta`, and expect those values as `posterPath` on the show and the movie.

- [ ] **Step 2: Run them and see them fail**

Run: `bun test test/tmdb.test.ts test/http/admin.test.ts`
Expected: FAIL on the new assertions.

- [ ] **Step 3: Implement**

`RawResult` gains `poster_path?: string | null`; `search` maps it. In `routes/admin.ts` the `review` helper returns `posterPath` beside `tmdbId` and `matchedTitle`. Add `posterPath: null` to the existing test literals the type check now flags.

- [ ] **Step 4: Run the suite and the type check**

Run: `bun test && bunx tsc --noEmit`
Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add src/metadata/tmdb.ts src/http/routes/admin.ts test/tmdb.test.ts test/matcher.test.ts test/scanner.test.ts test/http/admin.test.ts
git commit -m "feat(server): TMDB search results and unsure matches carry a poster path"
```

---

### Task 4: Check a TMDB key before it is saved

**Files:**
- Modify: `server/src/metadata/tmdb.ts`, `server/src/http/routes/admin.ts`
- Test: `server/test/tmdb.test.ts`, `server/test/http/admin.test.ts`

**Interfaces:**
- Produces: `export type KeyCheck = "ok" | "rejected" | "unreachable"`; `TmdbClient.checkKey(key: string): Promise<KeyCheck>`; `POST /admin/api/tmdb/check` with body `{ key: string }` answers `{ result: KeyCheck }`.

- [ ] **Step 1: Write the failing tests**

`tmdb.test.ts`, `"checkKey asks TMDB directly and reports ok, rejected or unreachable"`. Build the client with a cache whose `get` and `set` both throw (this proves the check never touches the cache) and a `fetchFn` that records the URL and headers:

| TMDB answers | `checkKey("K")` |
|---|---|
| 200 `{}` | `"ok"` |
| 401 | `"rejected"` |
| 500 | `"unreachable"` |
| `fetchFn` throws | `"unreachable"` |
| never answers (use the file's existing timeout pattern) | `"unreachable"` |

Assert the requested URL is `https://api.themoviedb.org/3/configuration?api_key=K`, and that `checkKey("eyJx")` requests `https://api.themoviedb.org/3/configuration` with `Authorization: Bearer eyJx` and no `api_key` parameter. `checkKey` uses the key passed in, not the client's configured key.

`admin.test.ts`, `"tmdb/check checks the given key, or the stored one for the mask, and saves nothing"`: with `spyOn(deps.tmdb, "checkKey").mockResolvedValue("rejected")`, `POST { key: "new" }` answers 200 `{ result: "rejected" }` and the spy was called with `"new"`; with stored key `"k"`, `POST { key: "••••" }` calls the spy with `"k"`; `POST {}`, `POST { key: "" }`, `POST { key: 5 }`, and `POST { key: "••••" }` with no stored key each answer 400; `deps.config()` is unchanged after every call.

- [ ] **Step 2: Run them and see them fail**

Run: `bun test test/tmdb.test.ts test/http/admin.test.ts`
Expected: FAIL (`checkKey` is not a function; the route answers 404).

- [ ] **Step 3: Implement**

In `TmdbClient`, move the URL-and-headers rule of `get` (v4 keys start with `eyJ` and go in a Bearer header; others go in `api_key`) into one private helper that takes the key as an argument, and use it from both `get` and `checkKey`. `checkKey` uses `withTimeout` like `get` and never throws. The route's 400 message is `"key is required"`.

- [ ] **Step 4: Run the suite and the type check**

Run: `bun test && bunx tsc --noEmit`
Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add src/metadata/tmdb.ts src/http/routes/admin.ts test/tmdb.test.ts test/http/admin.test.ts
git commit -m "feat(server): a TMDB key can be checked before it is saved"
```

---

### Task 5: Folder browser endpoint

**Files:**
- Create: `server/src/fs/folders.ts`
- Modify: `server/src/http/routes/admin.ts`
- Test: `server/test/folders.test.ts` (new), `server/test/http/admin.test.ts`

**Interfaces:**
- Produces, in `fs/folders.ts`:

```ts
export interface FolderEntry { name: string; path: string }
export interface FolderListing { path: string | null; parent: string | null; folders: FolderEntry[] }
export interface FolderEnv { platform: NodeJS.Platform; home: string; volumes: string; exists: (p: string) => boolean }
export class FolderError extends Error {}
/** `path` null lists the starting places. Throws FolderError with a message fit to show the owner. */
export function listFolders(path: string | null, env?: Partial<FolderEnv>): FolderListing
```

  `env` defaults: `process.platform`, `os.homedir()`, `"/Volumes"`, `existsSync`.
- Produces: `GET /admin/api/folders` (starting places) and `GET /admin/api/folders?path=<absolute path>` answer a `FolderListing`; a `FolderError` becomes 400 `{ error: message }`.

Rules, all from spec section 5:
- **Listing a path:** the answer's `path` is the normalised absolute path (`resolve`); `parent` is its `dirname`, or `null` when the path is a root. `folders` are its directories and its symlinks that resolve to a directory, sorted with `localeCompare(…, undefined, { sensitivity: "base", numeric: true })`. Left out: names starting with `.`; on `win32` also names starting with `$` and `System Volume Information`; entries that cannot be examined (a broken symlink) are skipped silently.
- **Starting places** (`path: null, parent: null`): on `win32`, `{ name: "C:", path: "C:\\" }` for each letter A to Z whose root `exists`; elsewhere `{ name: "Home", path: home }`, then one entry per directory in `volumes` when that folder exists, otherwise `{ name: "/", path: "/" }`.
- **Errors** (`<path>` is what the caller sent): not absolute: `"<path> is not a full path"`; does not exist: `"<path> can't be found"`; not a directory: `"<path> is not a folder"`; `EACCES` / `EPERM`: `"<path> can't be opened: no permission"`; anything else: `"<path> can't be opened"`.
- Folder names only: no files, no sizes, no reading of contents.

- [ ] **Step 1: Write the failing tests**

`folders.test.ts`, on a tree made with `tmpDir()` holding directories `b`, `A`, `a2`, `a10`, `.hidden`, a file `file.txt`, a symlink `link` to `b`, and a symlink `dead` to a missing target:

- `"lists sub-folders by name, without files, hidden folders and broken links"`: names are `["A", "a2", "a10", "b", "link"]`; each `path` is `join(root, name)`; `parent` is `dirname(root)`.
- `"normalises the path it was given"`: `root + "/b/../"` answers `path === root`.
- `"the root has no parent"` (skip on `win32`): `listFolders("/").parent === null`.
- `"says why a folder cannot be opened"` (Review Focus 3): `"relative/dir"` throws `FolderError` `"relative/dir is not a full path"`; a missing path throws `"… can't be found"`; the path of `file.txt` throws `"… is not a folder"`; a directory after `chmodSync(dir, 0o000)` throws `"… can't be opened: no permission"` (skip on `win32` and when `process.getuid?.() === 0`; restore the mode in `finally`).
- `"starting places off Windows are the home folder and the mounted volumes"`: with `env = { platform: "darwin", home: root, volumes: <a temp folder holding directories "USB" and "Media" and a file> }` the folders are `Home`, `Media`, `USB` with the right paths; with `volumes` pointing at a missing folder they are `Home` and `/`.
- `"starting places on Windows are the drives that exist"`: with `env = { platform: "win32", exists: (p) => p === "C:\\" || p === "E:\\" }` the folders are exactly `[{ name: "C:", path: "C:\\" }, { name: "E:", path: "E:\\" }]`.

`admin.test.ts`, `"folders lists a folder for the browser and answers 400 with a readable reason"`: a real temp folder answers 200 with its sub-folders; a missing path answers 400 and `error` ends with `"can't be found"`; no `path` answers 200 with `path: null`; a non-loopback caller gets 403.

- [ ] **Step 2: Run them and see them fail**

Run: `bun test test/folders.test.ts test/http/admin.test.ts`
Expected: FAIL (module not found; route 404).

- [ ] **Step 3: Implement `listFolders` and the route**

- [ ] **Step 4: Run the suite and the type check**

Run: `bun test && bunx tsc --noEmit`
Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add src/fs/folders.ts src/http/routes/admin.ts test/folders.test.ts test/http/admin.test.ts
git commit -m "feat(server): the admin API can list folders for a folder browser"
```

---

### Task 6: The new page's shell, served at /admin/new

**Files:**
- Create: `server/src/http/admin/page.html`, `admin.css`, `logic.js`, `admin.js`, `logic.d.ts`, `admin.d.ts`, `css.d.ts`
- Modify: `server/src/http/routes/admin.ts`
- Test: `server/test/admin-logic.test.ts` (new), `server/test/http/admin.test.ts`

**Interfaces:**
- Consumes: status fields from Tasks 1 and 2.
- Produces: `GET /admin/new` (loopback-only) answers one self-contained HTML document. The old page at `/admin` is untouched.
- Produces, in `logic.js`: one global, `const PantryLogic = { … }`, a plain script with no `import`, `export`, DOM or network access. Tests load it with `new Function(readFileSync(path, "utf8") + "\nreturn PantryLogic;")()`.
- Produces, in `admin.js`, for the view tasks: `api(path, opts)` (the same contract as the old page's `api`; every request goes through it), `el(tag, props, children)`, `toast(text)`, `toastError(what, err)` (stays until closed; shows `what` then the server's message), `confirmDialog({ title, body, confirmLabel, danger })` returning `Promise<boolean>`, `state.status` (the last status answer, or `null` when the last poll failed), `onStatus(fn)` (called after every poll), `defineView(name, { render(container), leave?() })`, `go(name)`, `refreshStatus()`.

How the files become one document (verified to type-check, run and bundle): `routes/admin.ts` imports all four with `with { type: "text" }`. `logic.d.ts` and `admin.d.ts` are each `declare const text: string; export default text;`; `css.d.ts` is `declare module "*.css" { const text: string; export default text; }`. `page.html` holds `/*ADMIN_CSS*/` inside its `<style>`, and `/*ADMIN_LOGIC*/` and `/*ADMIN_JS*/` each inside their own `<script>`; the route module builds the document once at load with `replace(placeholder, () => text)` (a function, so `$` in the assets is not interpreted).

`PantryLogic` functions and their pinned behaviour:

| Function | Behaviour |
|---|---|
| `relativeTime(then, now)` | `null` → `"never"`; under 60 s → `"just now"`; under 60 min → `"1 minute ago"` / `"N minutes ago"`; under 24 h → `"1 hour ago"` / `"N hours ago"`; under 48 h → `"yesterday"`; else `"N days ago"`. A `then` after `now` → `"just now"`. |
| `phaseName(phase)` | `walking` → `"Looking for files"`, `probing` → `"Reading files"`, `matching` → `"Finding posters"`, anything else → `""`. |
| `statusLine(status)` | `null` → `{ tone: "down", text: "Can't reach the server" }`; `scan.state === "scanning"` → `{ tone: "busy", text: "Checking for new files…" }`; else `{ tone: "ok", text: "Running" }`. |
| `setupSteps(status)` | `{ folders: libraries.length > 0, posters: tmdbConfigured, tv: tvPaired, subtitles: opensubtitlesConfigured }`. |
| `openStep(steps)` | the first of `"folders"`, `"posters"`, `"tv"` that is not done, else `"subtitles"`. |
| `landingView(status)` | `"home"` when `status.setupDone`, else `"setup"`. |
| `problems(status)` | an array of `{ kind, text, view }`, in this order: `no-folders` (no libraries; `"No library folders yet."`; view `folders`); one `folder-missing` per library with `found === false` (`"<path> can't be found. Is the drive plugged in?"`; view `folders`); `scan-error` (`"The last check for new files failed: <lastScanError>"`; view `help`); `no-posters` (`"Posters and descriptions are not set up."`; view `services`); `no-tv` (`"No TV is connected yet."`; view `null`). |
| `posterUrl(posterPath)` | `"https://image.tmdb.org/t/p/w185" + posterPath` when it matches `/^\/[A-Za-z0-9_-]+\.(jpg|jpeg|png|webp)$/`, else `null`. |
| `autostartLabel(platform)` | `"darwin"` → `"Start at login"`; anything else, including `undefined` → `"Start with Windows"`. |
| `pathExample(platform)` | `"darwin"` → `"/Users/you/Movies"`; `"linux"` → `"/home/you/media"`; anything else → `"D:\\Media\\TV"`. |
| `logLevel(line)` | the second space-separated word: `ERROR` → `"error"`, `WARN` → `"warn"`, else `"info"`. |
| `secretChanged(value)` | `false` for `""` and for `"••••"`, else `true`. |

- [ ] **Step 1: Write the failing tests**

`admin-logic.test.ts`: one test per row of the table, asserting exactly the values in it (for `relativeTime` use 0 s, 59 s, 60 s, 119 s, 59 min, 60 min, 23 h, 24 h, 47 h, 48 h, 10 days, and a future time; for `problems` a status with nothing wrong gives `[]`, and a status with every problem gives the five kinds in the listed order; for `posterUrl` also `"/a.jpg\" onerror=\"x"`, `"//evil.example/a.jpg"`, `"/a/../b.jpg"`, `null` and `""`, all `null`).

`admin.test.ts`:
- `"GET /admin/new serves the new page as one document"`: 200, `text/html`, the body contains `Pixel Pantry` and `PantryLogic`, contains none of the three placeholders, and has no `<link` or `<script src`; a non-loopback caller gets 403.
- `"the page's script never builds markup from text or opens browser dialogs"` (Review Focus 1): read `admin.js` and `logic.js` from disk and assert neither contains `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `alert(`, `confirm(` or `prompt(`; and that `admin.css`, `logic.js` and `admin.js` contain neither `</script` nor `</style` in any letter case.

- [ ] **Step 2: Run them and see them fail**

Run: `bun test test/admin-logic.test.ts test/http/admin.test.ts`
Expected: FAIL (files missing; route 404).

- [ ] **Step 3: Write `logic.js` and make `admin-logic.test.ts` pass**

- [ ] **Step 4: Write the shell: `page.html`, `admin.css`, `admin.js`, the declaration files and the route**

Spec section 1 is the description. What this task fixes beyond it:
- Views and their fragments: `home` `#/home`, `folders` `#/folders`, `review` `#/review`, `services` `#/services`, `settings` `#/settings`, `help` `#/help`, `setup` `#/setup`. Menu labels in order: Home, Library folders, Needs a look, Posters & subtitles, Settings, Help & logs; Setup first while `status.setupDone` is false. An unknown or empty fragment goes to `PantryLogic.landingView(status)` once the first status answer is in. In this task each view renders its heading only; Tasks 7 to 10 fill them through `defineView`.
- The Needs a look badge shows the number of entries of `GET unmatched`, fetched at load and whenever a scan finishes (status goes from scanning to idle).
- Status polling: every 15 s, every 3 s while scanning, one timer at a time (clear before setting). A failed poll sets `state.status = null`, shows the "down" status line, keeps whatever the views show, and keeps polling (Review Focus 2).
- Toasts live in an `aria-live="polite"` region; `confirmDialog` uses the native `<dialog>` with `showModal()`.
- Below 760 px wide the sidebar becomes a row of menu items above the content.
- The logo is the 8×8 pixel jar from the approved mockup (`.superpowers/brainstorm/59755-1797579831/content/admin-a-plus-c.html`, the inline `<svg class="jar">`); that file is also the reference for mood and proportions, not a pixel spec.

- [ ] **Step 5: Run the suite and the type check**

Run: `bun test && bunx tsc --noEmit`
Expected: all pass.

- [ ] **Step 6: Check in a browser** (see "Running the page")

Observe at `http://localhost:8799/admin/new`: the page lands on `#/setup` with Setup first in the menu; each menu item changes the fragment and the heading, and Back returns; the status line says "Running"; after stopping the server it says "Can't reach the server" within 15 s and the page stays usable, and after starting it again it returns to "Running" without a reload; at 700 px wide the menu is a row on top; Tab reaches every menu item with a visible focus ring; `http://localhost:8799/admin` still shows the old page.

- [ ] **Step 7: Commit**

```bash
git add src/http/admin/page.html src/http/admin/admin.css src/http/admin/logic.js src/http/admin/admin.js src/http/admin/logic.d.ts src/http/admin/admin.d.ts src/http/admin/css.d.ts src/http/routes/admin.ts test/admin-logic.test.ts test/http/admin.test.ts
git commit -m "feat(server): the new admin page's shell at /admin/new (sidebar, views, status line)"
```

---

### Task 7: Home, Settings, Help & logs

**Files:**
- Modify: `server/src/http/admin/admin.js`, `server/src/http/admin/admin.css`

**Interfaces:**
- Consumes: Task 6's `defineView`, `api`, `toast`, `toastError`, `confirmDialog`, `onStatus`, `state.status`; `PantryLogic.problems`, `relativeTime`, `phaseName`, `autostartLabel`, `logLevel`; the existing endpoints `status`, `config` (GET/PUT), `scan`, `pairing/reset`, `log?n=200`, `quit`.
- Produces: `pinBlock(pin)` returning the six-box PIN element, and `rescanButton()` returning a "Check for new files" button that is disabled while a scan runs; Tasks 8 and 10 reuse both.

Spec sections 3.1, 3.5, 3.6 and 4 are the description. What this task fixes beyond them:
- Home's headline is `"Everything's running"` when `problems(status)` is empty and no scan runs, `"Checking for new files…"` during a scan, otherwise `"Pixel Pantry needs a look"` with the problem cards under it. Each card with a `view` has one button that goes there.
- Connect a TV: `status.tvPaired` → "A TV is connected", plus "last seen <relativeTime>" when `tvLastSeenAt` is not null. "Get a new code" confirms with: title "Get a new code?", body "Every TV will ask for the new code the next time it connects.", then `POST pairing/reset` and `refreshStatus()`.
- Library card: counts from `status.counts`; "Last checked <relativeTime(scan.finishedAt)>"; during a scan a `<progress>` with `filesProcessed` of `filesSeen` and `phaseName(scan.phase)` in place of the button.
- Needs a look card: the first three entries of `unmatched` by `parsedTitle`, and a button to `#/review`; absent when the list is empty.
- Settings: the autostart switch saves on change with `PUT config { startWithWindows }`; the port field has its own Save, `PUT config { port }`; when the answer has `restartRequired`, a notice stays in the view: "Restart Pixel Pantry to use the new port. After that this page is at http://localhost:<new port>/admin." Quit confirms with title "Quit Pixel Pantry?", body "The TV app will stop working until it is started again.", then `POST quit` and replaces the page with "Pixel Pantry has stopped."
- Help & logs: every address as `http://<ip>:<port>`, the version, and the log. The log is polled every 5 s only while this view is open (`leave()` stops it); each line is its own element with a class from `logLevel`; "Only problems" hides `info` lines; "Copy" writes the shown lines to the clipboard and toasts "Copied"; the list follows the bottom only while it is scrolled to the bottom.
- Every button that sends a request is disabled until the answer is in.

- [ ] **Step 1: Implement the three views**

- [ ] **Step 2: Run the suite and the type check**

Run: `bun test && bunx tsc --noEmit`
Expected: all pass (the static guards of Task 6 still hold).

- [ ] **Step 3: Check in a browser**

Observe: on a fresh data folder Home says "Pixel Pantry needs a look" with the cards "No library folders yet.", "Posters and descriptions are not set up." and "No TV is connected yet."; after pairing with the `curl` line the TV card says "A TV is connected" within 15 s and the `no-tv` card is gone; "Get a new code" shows the dialog, Esc cancels it and the PIN is unchanged, confirming changes the PIN; with a stubbed scanning status the Library card shows the progress bar and "Reading files"; toggling autostart toasts "Saved" and survives a reload; saving port 8800 shows the restart notice (set it back to 8799 afterwards); a stubbed `platform: "darwin"` shows "Start at login"; the log shows lines, "Only problems" hides INFO lines, "Copy" toasts; leaving Help & logs stops the `log` requests (network panel); "Quit server" asks, then shows "Pixel Pantry has stopped." (restart the server for the next task).

- [ ] **Step 4: Commit**

```bash
git add src/http/admin/admin.js src/http/admin/admin.css
git commit -m "feat(server): Home, Settings and Help & logs on the new admin page"
```

---

### Task 8: Library folders with the folder browser

**Files:**
- Modify: `server/src/http/admin/admin.js`, `server/src/http/admin/admin.css`

**Interfaces:**
- Consumes: Task 5's `GET folders`; `config` (GET/PUT); `PantryLogic.pathExample`; Task 7's `rescanButton`.
- Produces: `folderEditor()` returning the element that holds the folder list with its Add / Change location / Remove actions (Task 10's first setup step embeds it), and `pickFolder({ title, confirmLabel })` returning `Promise<string | null>` (the dialog with the folder browser and the paste field).

Spec section 3.2 is the description. What this task fixes beyond it:
- The list comes from `status.libraries` (it carries `found`); the type label is "TV shows", "Anime" or "Movies".
- Every change is one `PUT config { libraries: [...] }` holding the whole list as `{ id, path, category }` (no `id` for a new folder), followed by `refreshStatus()`. Add appends; Change location replaces `path` on the same `id`; Remove drops the entry. A 400 answer (for example "… is inside the library folder …") shows through `toastError` and the list stays as it was.
- Add a folder: step one is the type, as three large choices ("TV shows: series with seasons", "Anime: kept apart on the TV", "Movies: one film per file"); step two is `pickFolder`. The confirm button reads `Choose "<folder name>"` and is disabled at the starting places.
- The folder browser opens at the starting places (`GET folders`); the breadcrumb's first crumb ("This computer") returns there; a click on a folder lists it; a 400 answer shows its message inside the dialog, above the list, and the breadcrumb and list keep working (Review Focus 3). "Or paste a path" reveals a text field with `pathExample(status.platform)` as placeholder; Enter lists that path.
- Remove confirms with title `Remove <path>?` and body "The files stay on your disk. They only leave the Pixel Pantry library."

- [ ] **Step 1: Implement the view, `folderEditor` and `pickFolder`**

- [ ] **Step 2: Run the suite and the type check**

Run: `bun test && bunx tsc --noEmit`
Expected: all pass.

- [ ] **Step 3: Check in a browser**

Make `$SCRATCH/media/tv`, `$SCRATCH/media/movies` and a folder named `Tom & <b>Jerry</b>` first. Observe: Add a folder → Movies → browse from Home (or the drive) to `$SCRATCH/media/movies` → Choose: the folder appears with "Movies", a toast confirms, the sidebar status line turns "Checking for new files…" briefly; the oddly named folder shows its name literally in the browser, not bold; pasting a path of a file shows "… is not a folder" in the dialog and browsing still works; adding `$SCRATCH/media` now fails with the server's "contains the library folder" message and the list is unchanged; Change location on the movies folder to `$SCRATCH/media/tv` keeps the row's type; deleting the folder on disk shows "can't be found" in red within 15 s and the matching card on Home; Remove asks, Esc cancels, confirming removes; the whole flow works with the keyboard only.

- [ ] **Step 4: Commit**

```bash
git add src/http/admin/admin.js src/http/admin/admin.css
git commit -m "feat(server): library folders with a folder browser on the new admin page"
```

---

### Task 9: Posters & subtitles, and Needs a look

**Files:**
- Modify: `server/src/http/admin/admin.js`, `server/src/http/admin/admin.css`

**Interfaces:**
- Consumes: Task 3's `posterPath` fields; Task 4's `POST tmdb/check`; `unmatched`, `tmdb/search?type=tv|movie&q=`, `match`, `config`; `PantryLogic.posterUrl`, `secretChanged`.
- Produces: `tmdbKeyForm(onSaved)` and `subtitlesForm(onSaved)` returning the two services' form elements (Task 10's steps 2 and 4 embed them).

Spec sections 3.3 and 3.4 are the description. What this task fixes beyond them:
- **TMDB key form.** "Check and save" sends `POST tmdb/check { key }`. `ok` → `PUT config { tmdbApiKey: key }`, toast "Saved", `refreshStatus()`, `onSaved()`. `rejected` → nothing is saved, the field keeps what was typed and shows "TMDB did not accept this key". `unreachable` → the key is saved the same way and the card shows "Saved, but couldn't check it: no connection to TMDB". The link to get a key is `https://www.themoviedb.org/settings/api`, opening in a new tab with `rel="noopener"`.
- **Subtitles form.** Fields: key, username, password; the account link is `https://www.opensubtitles.com/consumers`. Save sends `PUT config { opensubtitles: { … } }` with only the fields the owner changed: `username` always, `apiKey` and `password` only when `PantryLogic.secretChanged(value)` (Review Focus 4). A stored secret shows as `••••` (what `GET config` returns) with "Change", which clears the field for typing.
- **Needs a look.** Entries come from `GET unmatched` (`shows` with type `show`, `movies` with type `movie`), in the server's order. A card's search runs once, when the card first comes into view (`IntersectionObserver`), with `type=tv` for a show and `type=movie` for a movie and `q=parsedTitle`; it shows the first five results; "None of these" reveals a search field that reruns the search with what was typed.
- A candidate is a button holding the poster (`<img>` with `posterUrl(posterPath)`, `loading="lazy"`, `alt=""`; when `posterUrl` is `null` or the image errors, a plain tile with the title), the title, the original title when different, and the year.
- Picking a candidate, or "Yes, keep it" on an unsure match, sends `POST match { type, id, tmdbId }`; the card then shows `Got it: <title> (<year>)` and stays until the list is refetched when the scan finishes. A failed match restores the card and shows `toastError`.
- An unsure match (`lowConfidence`) shows the guess: poster from the entry's `posterPath`, "Is this <matchedTitle> (<year>)?", "Yes, keep it" and "No, show others" (which runs the search).
- When `status.tmdbConfigured` is false the view shows one message with a button to `#/services` and no cards. Empty list: "Everything is recognised."

- [ ] **Step 1: Implement the two views and the two forms**

- [ ] **Step 2: Run the suite and the type check**

Run: `bun test && bunx tsc --noEmit`
Expected: all pass.

- [ ] **Step 3: Check in a browser**

Observe: without a key, Needs a look shows the "not set up" message; in Posters & subtitles a made-up key shows "TMDB did not accept this key", `status.tmdbConfigured` stays false and the typed text is still in the field (with no internet the outcome is the "couldn't check it" text instead; note which one you saw); with a stubbed `tmdb/check` answering `ok` the card says "On"; save a subtitles key and password, then change only the username and save: `status.opensubtitlesConfigured` is still true and `config.json` in the data folder still holds the password. With stubbed `unmatched` (one unrecognised show titled `Tom & <b>Jerry</b>`, one unsure movie with `posterPath`) and stubbed `tmdb/search` (five results, one with `posterPath: null`, one with `posterPath: "/x.jpg\" onerror=\"alert(1)"`): the title shows literally; five candidates show, the two bad posters as plain tiles; picking one sends `match` with the right `type`, `id` and `tmdbId` (network panel) and the card says "Got it: …"; the unsure card asks "Is this …?" and "Yes, keep it" sends its `tmdbId`; a stubbed empty list shows "Everything is recognised."; the sidebar badge matches the number of entries.

- [ ] **Step 4: Commit**

```bash
git add src/http/admin/admin.js src/http/admin/admin.css
git commit -m "feat(server): posters & subtitles and picking titles by poster on the new admin page"
```

---

### Task 10: Setup

**Files:**
- Modify: `server/src/http/admin/admin.js`, `server/src/http/admin/admin.css`

**Interfaces:**
- Consumes: Task 1's `POST setup/done` and `status.setupDone`; `PantryLogic.setupSteps`, `openStep`, `landingView`; `folderEditor` (Task 8), `tmdbKeyForm` and `subtitlesForm` (Task 9), `pinBlock` (Task 7).

Spec section 2 is the description. What this task fixes beyond it:
- Heading "Let's stock your pantry"; under it "N of 4 steps done" (N counts the four flags of `setupSteps`) and a progress bar.
- The open step is `openStep(setupSteps(status))` unless the owner opened another with "Edit"; that choice lasts until the view is left.
- Step summaries when done: folders: "N folders · X TV shows, Y anime, Z movies found" from `status.counts`; posters: "Connected to TMDB"; TV: "A TV is connected"; subtitles: "Subtitle search is on".
- Step 3 shows `pinBlock`, the three instruction boxes ("Open the app", "It finds this PC", "Type the code"), and the hand-typed address `<first LAN address>:<port>`. While step 3 is the open step and the view is open, status is polled every 3 s; `leave()` restores the normal interval.
- Finishing: saving step 4, "Skip for now" on step 4, and "Skip setup" each send `POST setup/done`, then `refreshStatus()` and `go("home")`. "Skip for now" is offered only when steps 1 to 3 are done; "Skip setup" always.
- After `status.setupDone` is true the Setup menu item is gone and `#/setup` goes to Home.

- [ ] **Step 1: Implement the view**

- [ ] **Step 2: Run the suite and the type check**

Run: `bun test && bunx tsc --noEmit`
Expected: all pass.

- [ ] **Step 3: Check in a browser**

Start from a fresh data folder (port 8799). Observe: the page lands on Setup, "0 of 4 steps done", step 1 open; adding a folder ticks step 1 and opens step 2; with `tmdb/check` stubbed to `ok`, saving a key ticks step 2 and opens step 3; running the `curl` pair line ticks step 3 by itself within about 3 s and opens step 4; "Edit" on step 1 reopens the folder editor; "Skip for now" lands on Home and Setup is gone from the menu; after a reload the page lands on Home; "Get a new code" on Home does not bring Setup back (the `no-tv` card shows instead); typing `#/setup` goes to Home. Second run on another fresh data folder: "Skip setup" at step 1 lands on Home with the three problem cards. Third run: a data folder whose `config.json` already has a library and no `setupDone` lands on Home and never shows Setup.

- [ ] **Step 4: Commit**

```bash
git add src/http/admin/admin.js src/http/admin/admin.css
git commit -m "feat(server): guided first-run setup on the new admin page"
```

---

### Task 11: Switch /admin to the new page

**Files:**
- Delete: `server/src/http/admin/index.html` (the old page), then rename `server/src/http/admin/page.html` to `index.html`
- Modify: `server/src/http/routes/admin.ts`, `server/test/http/admin.test.ts`, `server/README.md`, `docs/superpowers/specs/2026-10-26-pixel-pantry-design.md`

**Interfaces:**
- Produces: `GET /admin` serves the new page; `/admin/new` no longer exists (404).

- [ ] **Step 1: Check that the old page has nothing the new one lacks**

Read the old `index.html` as it is now (another session may have changed it since this plan was written, for example the macOS "Start at login" label) and compare its actions and labels with the list in Global Constraints. Port anything missing into the new page before deleting the old one, and say what you ported in the commit message.

- [ ] **Step 2: Update the tests**

`"GET /admin serves the admin page"` asserts what Task 6's `/admin/new` test asserted (one document, `PantryLogic` present, no placeholders, no `<link` or `<script src`); the `/admin/new` test becomes `"/admin/new is gone"` expecting 404 for a loopback caller.

- [ ] **Step 3: Run them and see them fail, then switch the route and move the files**

Run: `bun test test/http/admin.test.ts`
Expected before the switch: FAIL. Use `git rm` and `git mv` for the two file operations so history follows the rename.

- [ ] **Step 4: Update the docs**

`server/README.md`: the Layout line names `src/http/admin/` (`index.html`, `admin.css`, `logic.js`, `admin.js`: the admin page, embedded in the exe and served as one document). In `2026-10-26-pixel-pantry-design.md`, under "### Admin page", add one line pointing to `2026-12-18-admin-redesign-design.md` as the current description of the page.

- [ ] **Step 5: Run the suite, the type check, and prove the page is embedded**

Run: `bun test && bunx tsc --noEmit`
Expected: all pass.

Run: `bun build ./src/index.ts --target=bun --outfile "$SCRATCH/bundle.js" && grep -c "PantryLogic" "$SCRATCH/bundle.js"`
Expected: a count above 0 (the page's script is inside the bundle, as it will be inside the exe).

- [ ] **Step 6: Final browser pass at `http://localhost:8799/admin`**

Run the spec's section 7 list end to end on the real URL: a fresh config walks Setup to Home; an existing config lands on Home; add, change and remove a folder; a scan in progress; an unrecognised title matched by poster; an unsure match kept; a wrong TMDB key (not saved); a new TV code after setup (Home, not Setup); a changed port; the log filter; a 700 px wide window; keyboard only (every action reachable, dialogs trap focus and close on Esc). Also: `http://localhost:8799/` redirects to `/admin`, and the browser console shows no errors during the pass. Report each item as seen or not seen.

- [ ] **Step 7: Commit**

```bash
git add src/http/admin src/http/routes/admin.ts test/http/admin.test.ts README.md ../docs/superpowers/specs/2026-10-26-pixel-pantry-design.md
git commit -m "feat(server): the redesigned admin page replaces the old one at /admin"
```

---

## Not in this plan

- Building and publishing a new Windows exe (`bun run package:win`, `publish:dist`): the owner decides when to ship.
- The macOS server work and its files. Where the two meet (`status.platform`, the autostart label), this plan reads the field and works without it.
