# Pixel Pantry admin page redesign — design

Date: 2026-12-18
Status: draft, awaiting owner approval

## Intent

The admin page (`http://localhost:<port>/admin`) works, and the owner, a
programmer, has no trouble with it. But it reads like a developer tool: four
boxes of raw status, a settings form with "TMDB API key", an "Unmatched" list
of text rows, a raw log. The owner wants it friendlier and better looking, so
that an ordinary person who is not a programmer can set the server up and look
after it without help.

Who it is for: someone who installed Pixel Pantry on their PC, can find a
folder in Explorer and type a code on a TV, and does not know what an API key,
a port or a log is.

## Goals

- A person who has never seen the page can get from a fresh install to a
  working TV by following what the page says, in order.
- After setup, the first screen answers three questions at a glance: is it
  working, how do I connect a TV, does anything need me.
- Fixing a title the scanner could not recognise is a matter of picking the
  right poster, not reading TMDB ids.
- The page looks like it belongs to the TV app: same dark background and amber
  accent.
- Technical things (port, log, quit) are still there for the owner, out of the
  way.

## Non-goals

- The phase 2 browser UI for watching on the PC. This is the admin page only.
- Translating the page. It stays English, like the TV app.
- A light theme.
- Mobile-first layout. The page is opened on the PC the server runs on; it
  must not break in a narrow window, and that is all.
- New admin features beyond the ones listed under "Server changes".
- Changing the TV-facing API (`/api/*`), the tray menu, or the security model
  (admin stays loopback-only with the Host check).

## Anti-goals

- Losing anything the page can do today. Every action of the current page
  (rescan, quit, reset pairing, edit folders, port, keys, start-with-Windows,
  match/keep a title, read the log) has a place in the new one.
- A build step, a framework or a web font. The page is embedded as text in the
  compiled exe and must work with no internet (TMDB posters are the one thing
  that needs it, and their absence must not break a view).
- Browser `alert()` / `confirm()` dialogs.
- Jargon in the main path: "API key", "TMDB id", "port", "unmatched", "scan
  phase" do not appear outside Settings and Help & logs. (The names TMDB and
  OpenSubtitles do appear, as the names of the services.)

## Constraints and facts

- Today the whole page is `server/src/http/admin/index.html` (365 lines, inline
  CSS and JS), imported with `with { type: "text" }` in
  `server/src/http/routes/admin.ts` and served at `GET /admin`.
- The admin API it uses: `status`, `config` (GET/PUT), `pairing/reset`,
  `unmatched`, `tmdb/search`, `match`, `scan`, `log`, `quit`, all under
  `/admin/api/`. Secrets come back masked as `••••`; sending the mask back
  keeps the stored value.
- A library folder is a path plus a type (`tv`, `anime`, `movies`). The type of
  an existing folder cannot change (remove and add again).
- Changing the port needs a restart; the PUT answers `restartRequired`.
- The pairing PIN is six digits. The server does not record today whether a TV
  has ever paired.
- TMDB search results today carry `id`, `title`, `originalTitle`, `year`,
  `popularity`: no poster.
- TV app colours (`tv/.../ui/theme/Color.kt`): background `#0E0F13`, surface
  `#13151B`, accent `#E5A50A`, text `#E8E8EA`, secondary text `#9A9CA6`, text
  on accent `#0E0F13`.
- The only test that touches the page checks that `GET /admin` returns HTML
  containing "Pixel Pantry". The page's JavaScript has no tests.
- A macOS server design is being written in parallel
  (`2026-12-18-pixel-pantry-mac-server-design.md`). It adds `platform` to
  `/admin/api/status`, relabels "Start with Windows" as "Start at login" on
  macOS, and opens the admin page by itself on first start when no folder is
  configured. This redesign must not assume Windows: path examples and the
  autostart label follow `platform` when the field is present and fall back to
  the Windows wording when it is not.

## Approaches

Three layout directions were shown to the owner as mockups
(`.superpowers/brainstorm/59755-1797579831/content/admin-directions.html`,
not committed; a reference for mood, not a pixel spec).

- **A. Sidebar app.** Dark with amber, a left menu, one topic per view, a Home
  view that summarises. Familiar from Plex and Jellyfin, each view is calm,
  easy to extend. The biggest rebuild: view switching inside the page.
- **B. One calm page.** A single narrow column read top to bottom, what needs
  a decision first, technical things folded away. The smallest change, but
  grows long as things are added.
- **C. Guided setup.** On first run the page walks through numbered steps in
  plain language, then turns into the normal overview. The best first
  experience, but setup happens once, so it is a layer on top of A or B rather
  than a direction of its own.

**The owner picked A with C:** the sidebar app, with the guided setup as its
first-run view.

How it is built (author's call; the owner handed this over):

- **Plain HTML, CSS and JavaScript, no framework, no build step** (chosen).
  It is what the page is today, it keeps the exe packaging unchanged, and the
  page is small enough not to need more.
- React with a bundler, shared with the phase 2 UI: rejected. Phase 2 is not
  started, and it would add a build step to the exe packaging for a page of
  this size.
- Restyling the current single page without restructuring: that is direction
  B, which the owner did not pick.

## Design

### 1. Shell

- A fixed left sidebar (about 216 px) and a content area. Sidebar: the logo (a
  small pixel-art jar drawn as inline SVG) and "Pixel Pantry", the menu, and at
  the bottom a status line: a green dot and "Running", or an amber dot and
  "Checking for new files…", or a red dot and "Can't reach the server" when the
  status poll fails.
- Menu, in order: **Home**, **Library folders**, **Needs a look** (with a
  count badge when not empty), **Posters & subtitles**, **Settings**,
  **Help & logs**. While setup is unfinished (see 2), **Setup** is the first
  item.
- Each view has its own URL fragment (`#/home`, `#/folders`, `#/review`,
  `#/services`, `#/settings`, `#/help`, `#/setup`) so reload and the back
  button work. No fragment lands on Setup while setup is unfinished, otherwise
  on Home.
- Below about 760 px wide the sidebar becomes a row of menu items above the
  content.
- Colours are the TV app's (see Constraints). System fonts only
  (`"Segoe UI Variable Text", "Segoe UI", system-ui, -apple-system, sans-serif`;
  a monospace stack for the PIN and the log).
- Feedback: a result of an action shows as a short message near the bottom of
  the window that goes away by itself ("Saved", "Checking for new files…"); an
  error stays until closed and says what happened in plain words, with the
  server's message after it. A destructive action (remove a folder, get a new
  TV code, quit the server) asks first in an in-page dialog (the native
  `<dialog>` element) that says what will happen.
- Keyboard and screen reader basics: everything reachable by Tab with a
  visible focus ring, dialogs trap focus and close on Esc, status changes
  announced through an `aria-live` region, `prefers-reduced-motion` respected,
  text contrast at least 4.5:1.

### 2. Setup (first run)

A view with a heading, "N of 4 steps done", a progress bar, and four steps.
One step is open at a time (the first unfinished one); a finished step shows a
tick, a one-line summary and "Edit", which opens it again.

1. **Choose your folders.** The same editor as the Library folders view (3.2).
   Done when at least one folder is configured.
2. **Turn on posters and descriptions.** Explains in two sentences that a free
   service called TMDB provides posters and episode names, with a link to
   where the key is obtained and three short numbered instructions; one field
   to paste the key; "Check and save" (the key check is described in 3.4).
   Done when a key is configured.
3. **Connect your TV.** Three short boxes (open the app on the TV; it finds
   this PC when both are on the same network; type the code), the PIN in six
   large boxes, and, smaller, the address to type by hand if the TV does not
   find the PC. Done when a TV has paired (see Server changes); the step ticks
   itself without a reload.
4. **Subtitle search (optional).** Explains what it gives, the OpenSubtitles
   fields, "Save", and "Skip for now".

Setup finishes once, and stays finished. It finishes when steps 1 to 3 are
done and the owner then saves step 4 or chooses "Skip for now", or at any time
when the owner chooses "Skip setup" (a quiet link at the bottom of the view).
At that moment the page tells the server, which records it in the config
(`setupDone`, see Server changes). From then on the Setup item is gone from
the menu and the landing view is Home, whatever happens later: getting a new
TV code or removing the last folder shows up as a problem card on Home, not as
Setup coming back. Skipping never blocks anything: the sidebar works during
setup.

An installation that exists before this redesign never sees Setup: a config
that has no `setupDone` value and has at least one library folder is treated
as done. (Author's call, changed after the builder check: the first draft kept
"skipped" in the browser's `localStorage`, which would have shown Setup again
in another browser, after a port change, or to an existing owner without
OpenSubtitles.)

### 3. Views

**3.1 Home.**

- A headline that states the situation: "Everything's running", or "Checking
  for new files…", or the problem (below). Under it, one line with the address
  the TV uses.
- Problems, when there are any, as cards at the top, each with one button that
  goes to the fix: a library folder that is not found ("E:\Movies can't be
  found. Is the drive plugged in?"), the last scan error, posters not set up,
  no folders yet.
- **Connect a TV**: the PIN in six boxes, one sentence of instruction, whether
  a TV has paired ("A TV is connected" with when it was last seen, when
  known), and a quiet "Get a new code" that warns it disconnects every TV.
- **Your library**: the three counts (TV shows, Anime, Movies), when it was
  last checked in relative words ("5 minutes ago"), and "Check for new files".
  During a scan: a progress bar with "Looking for new files… 312 of 480" in
  place of the button. The three scan phases get plain names ("Looking for
  files", "Reading files", "Finding posters").
- **Needs a look**: the count and the first few titles with a button to the
  Needs a look view; absent when there is nothing.

**3.2 Library folders.**

- A list of folders: the path, its type as a label, and "can't be found" in
  red when it is missing. Each has "Change location" and "Remove".
- "Change location" opens the folder browser (or a pasted path) and saves the
  new path on the same folder, keeping its id and type, as editing the path
  does today. It is the fix the "can't be found" problem card on Home leads
  to when a drive letter changed or the folder moved. (Added after the builder
  check: remove-and-add would give the folder a new id and re-read every
  file.)
- "Remove" asks first, and says the files stay on disk and only leave the
  library.
- "Add a folder" opens a dialog: pick a type (three large choices with a line
  each: TV shows, Anime, Movies), then choose the folder with the folder
  browser (below) or paste a path. Adding saves immediately and starts a
  check; there is no separate Save for folders.
- **Folder browser**: a list of the computer's drives or top-level places,
  click to go into a folder, a breadcrumb to go back up, "Choose this folder".
  Folders only, no files. It needs a new endpoint (Server changes).
- "Check for new files" is here too.

**3.3 Needs a look.**

- One card per title the scanner could not recognise or was unsure about: the
  name as parsed from the files, where it is (type, number of files for a
  show), and candidates as poster cards (poster, title, original title when
  different, year).
- Unrecognised title: the page searches TMDB with the parsed name when the
  card comes into view and shows the first results as candidates. "None of
  these" reveals a search box to try another name.
- Unsure match (the scanner's low-confidence case): the card shows the guess
  with its poster and asks "Is this right?" with "Yes, keep it" and "No, show
  others" (which runs the search as above).
- Picking a candidate marks the card as done at once ("Got it: The Bear
  (2022)"), and the list refreshes when the scan the server starts has
  finished.
- When the list is empty: "Everything is recognised."
- When posters are not set up, the view says so and links to Posters &
  subtitles instead of showing failing searches.
- A poster that fails to load is replaced by a plain tile with the title.

**3.4 Posters & subtitles.**

- Two cards, one per service, each with what it gives in one sentence, its
  state ("On" / "Not set up"), its fields, a link to where the key or account
  is obtained, and its own Save.
- **The TMDB key is checked before it is saved**, here and in setup step 2,
  through a new endpoint (Server changes) that asks TMDB directly, past the
  server's response cache. Three outcomes: accepted, the key is saved and the
  card says "On"; rejected, the key is not saved, the previous one (if any)
  stays, and the field says "TMDB did not accept this key"; TMDB could not be
  reached, the key is saved and the card says "Saved, but couldn't check it:
  no connection to TMDB". (Author's call after the builder check: a rejected
  key must not end up stored, or every title lands in Needs a look; a missing
  internet connection must not block setup.)
- A stored secret shows as filled dots with "Change"; it is not sent back
  unless changed (the existing mask behaviour).

**3.5 Settings.**

- Start with Windows (a switch; saves when toggled; labelled "Start at login"
  when `platform` is `darwin`).
- Port, with a line saying what it is for and that changing it needs a
  restart; after saving a changed port, a notice that stays: "Restart Pixel
  Pantry to use the new port."
- "Quit server", with the confirmation dialog, and the "Pixel Pantry has
  stopped" screen after it.

**3.6 Help & logs.**

- The address list for the TV, the server version.
- Activity log: the last 200 lines, newest at the bottom, refreshed every
  5 s while the view is open, warnings and errors coloured, a switch "Only
  problems", and "Copy" to put the shown lines on the clipboard. It keeps the
  current behaviour of following the bottom only while scrolled to the bottom.

### 4. Polling

As today: status every 15 s, every 3 s during a scan; the log only while Help
& logs is open; the Needs a look list when its view opens and when a scan
finishes. While Setup step 3 is the open step, status is polled every 3 s so
the tick appears soon after the TV pairs.

### 5. Server changes

All under `/admin/api/`, loopback-only like the rest.

- **Posters in search.** `TmdbSearchResult` gains `posterPath` (TMDB's
  `poster_path`, or null). The page builds the image URL itself
  (`https://image.tmdb.org/t/p/w185<posterPath>`) and loads it straight from
  TMDB; the server's image cache is not involved. `unmatched` entries that are
  low-confidence matches also carry the guess's `posterPath` and `year`, from
  what the database already holds for that show or movie.
- **Folder browser.** `GET /admin/api/folders?path=<absolute path>` answers
  `{ path, parent, folders: [{ name, path }] }`: the sub-folders of `path`,
  sorted by name, hidden and system folders left out. Without `path` it
  answers the starting places: on Windows the drive letters that exist, on
  other systems the home folder and `/Volumes` entries (or `/` where there is
  no `/Volumes`). A path that does not exist or cannot be read answers 400
  with a readable message. It lists folder names only: no files, no sizes, no
  reading of contents.
- **Has a TV paired.** A successful `POST /api/pair` records the time in the
  config as `auth.pairedAt`; `pairing/reset` clears it. Every authenticated
  `/api` request updates an in-memory "last seen" time (not saved). `status`
  gains `tvPaired` (boolean) and `tvLastSeenAt` (epoch ms or null). Upgrade
  case: a config without `pairedAt` counts as paired from the first
  authenticated `/api` request after the upgrade, which then records
  `pairedAt`, so an existing owner's TV does not have to pair again and Home
  says "A TV is connected" as soon as the TV is next used.
- **Setup done.** The config gains `setupDone` (boolean). `POST
  /admin/api/setup/done` sets it to true; nothing sets it back. `status`
  reports it. When a config is loaded without the field, it is true if the
  config has at least one library folder and false otherwise.
- **TMDB key check.** `POST /admin/api/tmdb/check` with `{ key }` (the mask
  means the stored key) makes one request to TMDB with that key that does not
  go through the response cache, and answers `{ result: "ok" | "rejected" |
  "unreachable" }`: "rejected" when TMDB answers 401, "unreachable" for a
  timeout, a network error or any other answer. It stores nothing.
- **Version.** `status.version` already exists and is shown on Help & logs as
  it is.
- `status.platform` comes from the macOS work. If this redesign lands first,
  it adds the field (`process.platform`) itself; the macOS design describes
  the same field.

Everything else the page needs is already in the admin API. Changing a
folder's location is the existing config PUT with the folder's id and a new
path.

### 6. Files

The page's source is split into three files in `server/src/http/admin/`:
`index.html`, `admin.css`, `admin.js`, each embedded as text the way
`index.html` is today. `GET /admin` still answers one self-contained HTML
document (the route puts the CSS and JS into it), so there are no extra
requests and nothing new to cache. (Author's call: one 1500-line file is
harder to work in than three; one response keeps the serving and the
loopback rules exactly as they are.)

### 7. Testing

- Server changes are covered by `bun test` in the existing style
  (`server/test/http/admin.test.ts`, `auth.test.ts`, `tmdb.test.ts`): the
  folder endpoint against a temporary directory tree, `posterPath` in search
  and in low-confidence unmatched entries, `pairedAt` on pair and its clearing
  on reset, `tvPaired` / `tvLastSeenAt` in status, the upgrade case,
  `setupDone` (the endpoint, its default for an old config with and without
  folders, that nothing unsets it), the key check's three results and that it
  is not answered from the cache.
- The `GET /admin` test additionally checks that the document contains the CSS
  and the JS inline.
- Page logic that can be a pure function (relative time, which setup step is
  open, the plain name of a scan phase, problem cards from a status object)
  lives in functions the tests can import or evaluate without a browser.
  (Author's call; the builder picks how.)
- The page itself is verified by driving it in a real browser against a dev
  server: a fresh config walks through Setup to Home; an existing config lands
  on Home; adding and removing a folder; a scan in progress; an unrecognised
  title matched by poster; an unsure match kept; a wrong TMDB key (not saved);
  a folder's location changed; a new TV code after setup (Home, not Setup); a
  changed port; the log filter; a narrow window; keyboard only.

## Left to the builder

- Exact spacing, sizes, icons (inline SVG or text glyphs; no icon font) and the
  wording of each sentence, within the rules under Anti-goals.
- How views are switched and state is kept inside `admin.js`.
- How many search candidates a Needs a look card shows at first, and how many
  titles Home previews.
- Whether the folder browser remembers the last place it was opened.
- How the three source files are put into one response.

## Calls the author made (for the owner to check)

1. Plain HTML/CSS/JS with no build step, source split into three files.
2. A folder browser, so nobody has to type `D:\Media\TV`. It is the one new
   capability, and needs a new loopback-only endpoint that lists folder names.
3. The server records that a TV has paired, so Setup can tick step 3 by itself
   and Home can say "A TV is connected".
4. Setup finishes once and never comes back; the server remembers it. An
   installation that already has folders never sees Setup.
5. Folders save when added or removed; services and port have their own Save;
   the autostart switch saves when toggled. There is no page-wide Save.
6. Posters load straight from TMDB in the browser.
7. English only, dark only.
8. A TMDB key is checked before it is saved; a rejected key is not saved.
9. A folder's location can be changed in place ("Change location"), which
   keeps what the server already knows about its files.
