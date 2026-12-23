# Library round (missing episodes, genre filter, random movie, collections) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The admin page lists the episodes that have aired and are not on the disk; the TV can narrow a section to one genre, offer a random film, and shows the films of a TMDB collection as one card with its own page.

**Architecture:** The server stores what TMDB says exists (episode lists per season, a film's collection) and works out "missing" from its own database at request time, so no page waits for TMDB. A small checker keeps the stored episode lists current after scans and once an hour (it only asks TMDB when a show is due). Genre filtering, the random pick and collection grouping are done by the server; the TV asks for them with query parameters, and the installed app, which sends none, gets today's answers.

**Tech Stack:** Bun 1.3 + TypeScript + Hono + bun:sqlite (`bun test`), plain JS admin page (`logic.js` is the tested part), Kotlin + Compose for TV + kotlinx.serialization (`./gradlew :app:testDebugUnitTest`).

**Spec:** `docs/superpowers/specs/2026-12-23-library-browsing-design.md`. Read it before starting; it has the screen sketches and the wording of every rule.

## Global Constraints

- **The installed TV app keeps working against the new server.** New JSON fields are fine (`ignoreUnknownKeys = true`). A card of a kind other than `show` or `item` fails the whole page in the installed app, so collection cards are sent only when the request carries `collections=1`. A request without the new parameters gets exactly today's rows.
- **A new TV app against an older server must not break:** no `genres` in the page means no chips, `random` absent means no "Random movie" button, no `missing` means no line, and an older server never sends a collection card.
- **No TMDB request on the way to a page.** `GET /api/...` and `GET /admin/api/...` read the database only. TMDB is asked by the scan and by `MissingChecker` alone.
- TMDB traffic: the checker asks only for shows that are matched, live, not ignored, and have a starting point; only seasons from the starting season on; a show TMDB calls `Ended` or `Canceled` is rechecked after 7 days, any other after 20 hours.
- Season 0 (specials) is never missing. Unmatched shows have nothing missing.
- Text in English, in the words already on the pages: "on the PC", "Check now", "Needs a look". The six digits are the "TV code".
- Database changes are new entries appended to `MIGRATIONS` in `server/src/db/schema.ts`; never edit V1 to V3.
- Work on `main`, no branches. Other sessions edit the same working tree: stage only the files of your task by explicit path (`git add <path> ...`), never `git add -A`, `git stash`, `git reset --hard` or `git checkout -- <file>`. `server/README.md`, `server/package.json`, `server/src/tray.ts`, `server/test/tray.test.ts` and two TV drawables carry another session's uncommitted changes: leave those hunks unstaged.
- Never push or publish. Never open, print or commit `tv/keystore.properties` or the keystore.
- TV build environment: `export JAVA_HOME=/opt/homebrew/opt/openjdk@17 PATH="/opt/homebrew/opt/openjdk@17/bin:$PATH" ANDROID_HOME="$HOME/Library/Android/sdk"`, commands run in `tv/`.
- Each task ends with the full suite of its side green: `cd server && bun test && bunx tsc --noEmit`, or `cd tv && ./gradlew :app:testDebugUnitTest`.

## Review Focus

- **The installed app asks for a section that now has a collection.** `GET /api/categories/movies` without `collections=1` must list the films one by one, with no card of kind `collection` anywhere. (Test in Task 6.)
- **TMDB cannot be reached, or no key is set, when the checker runs.** The stored episode lists stay, the admin view still answers and says the check failed, the next hourly run tries again. (Tests in Tasks 2 and 3.)
- **A show's files do not line up with TMDB's numbering** (anime numbered absolutely, a file claiming episode 30 of a 12-episode season). The show is left out of the list; it must not produce dozens of false "missing" lines. (Test in Task 1.)
- **A genre name with `&` and spaces** ("Sci-Fi & Fantasy", "Action & Adventure") travels as a query parameter in both directions. (Tests in Tasks 5 and 9.)
- **A collection drops below two films while its page is open** (a film deleted from its own page). The collection route answers 404 and the TV goes back to Movies instead of showing an error. (Tests in Tasks 6 and 10.)

---

### Task 1: Stored TMDB episode lists and the missing rule

**Files:**
- Modify: `server/src/db/schema.ts` (append `V4`), `server/src/library/repo.ts`
- Create: `server/src/library/missing.ts`
- Test: `server/test/missing.test.ts`, `server/test/db.test.ts` (migration lands on an existing V3 database)

**Interfaces:**
- Produces (schema V4): table `tmdb_episodes(show_id INT NOT NULL, season INT NOT NULL, episode INT NOT NULL, title TEXT, air_date TEXT, PRIMARY KEY(show_id, season, episode))`; columns `shows.tmdb_status TEXT`, `shows.missing_ignored INT NOT NULL DEFAULT 0`, `shows.missing_checked_at INT`. `ShowRow` gains `tmdb_status: string | null`, `missing_ignored: number`, `missing_checked_at: number | null`; `tmdb_status` joins `SHOW_META`.
- Produces (`Repo`): `replaceTmdbEpisodes(showId: number, season: number, episodes: { episode: number; title: string | null; air_date: string | null }[]): void` (one transaction: the season's rows are replaced); `listTmdbEpisodes(showId: number): { season: number; episode: number; title: string | null; air_date: string | null }[]`; `clearTmdbEpisodes(showId: number): void`; `setShowMissingIgnored(id: number, ignored: boolean): void`; `setShowMissingChecked(id: number, at: number | null): void`.
- Produces (`missing.ts`):
  - `interface MissingEpisode { season: number; episode: number; title: string | null; airDate: string }`
  - `startingPoint(db: Database, showId: number): { season: number; episode: number } | null` — the lowest (season, episode) among the show's episode items with `season_number >= 1`, deleted ones included.
  - `missingEpisodes(db: Database, showId: number, today: string): MissingEpisode[]` — `today` is `YYYY-MM-DD`; ordered by season, episode.
  - `episodeRanges(eps: { season: number; episode: number }[]): string[]` — `["S02E05–E08", "S03E01"]` (en dash, two-digit padding, consecutive episodes of a season merge).
  - `localDate(now: number): string` — the server's local date as `YYYY-MM-DD`.

The rule in `missingEpisodes`, all of it in SQL over the database (no TMDB): a row of `tmdb_episodes` with `season >= 1` is missing when its `air_date` is not null and `<= today`; no live item of the show covers it with a live file (an item covers `episode_number .. COALESCE(episode_end, episode_number)`; "live file" is `files.deleted_at IS NULL`); no item covering it (deleted or not) has `playback.watched = 1`; and it is not before the starting point. The function returns `[]` for a show that is unmatched (`tmdb_id IS NULL`), hidden (`deleted_at`), ignored, without a starting point, or whose numbering is not trusted. The numbering is not trusted when some live episode item with `season_number >= 1` has no `tmdb_episodes` row and either that season has stored rows (the file claims an episode TMDB's list does not have) or TMDB has no such season at all (no `seasons` row for it with `episode_count > 0`). A season TMDB has but whose list is not stored yet is merely pending and switches nothing off.

- [ ] **Step 1: Write the failing tests** in `server/test/missing.test.ts`, each on a fresh database seeded through `Repo` (helpers in `test/helpers.ts`), with `today = "2026-12-23"` and a show whose season 2 is stored as episodes 1 to 8 aired weekly up to `2026-12-20`, plus episode 9 dated `2026-12-27` and episode 10 with no date:

```ts
test("gaps and episodes after the newest file are missing", ...)        // files E1,E2,E4 → missing E3,E5,E6,E7,E8
test("an unaired or undated episode is not missing", ...)                // E9, E10 never listed
test("watched and deleted is not missing", ...)                          // E3 item deleted_at set, playback.watched=1 → not listed
test("deleted without being watched is missing again", ...)              // E3 deleted, watched=0 → listed
test("marked watched without a file is not missing", ...)                // E5 item, no live file, watched=1 → not listed
test("nothing before the starting point", ...)                           // only S03 files; S01,S02 stored → none of S01,S02 listed
test("the starting point counts deleted episodes", ...)                  // S02E01 deleted+watched, S02E04 live → E2,E3 listed
test("a file covering two episodes covers both", ...)                    // item E5 with episode_end 6 → E5,E6 not listed
test("a season with no files after the starting season is missing whole", ...) // files in S01 only, S02 stored and aired → S02E01..E08
test("specials are never missing", ...)                                  // season 0 rows stored → none listed
test("an ignored, an unmatched and a hidden show have nothing missing", ...)
test("a file TMDB's list does not have switches the show off", ...)      // live item S02E30, S02 stored with 10 rows → []
test("a file in a season TMDB does not have switches the show off", ...) // seasons table has S01 only (100 episodes stored); live items S01E01 and S02E05 → []
test("a season not fetched yet switches nothing off", ...)               // seasons table has S01,S02; S02 has no stored rows; live item S02E01 → S01 gaps still listed
test("episodeRanges", () => {
  expect(episodeRanges([{season:2,episode:5},{season:2,episode:6},{season:2,episode:7},{season:2,episode:8},{season:3,episode:1},{season:3,episode:4},{season:3,episode:5}]))
    .toEqual(["S02E05–E08", "S03E01", "S03E04–E05"]);
  expect(episodeRanges([{season:12,episode:101}])).toEqual(["S12E101"]);
});
```

  In `test/db.test.ts`: a database created at V3 (run `MIGRATIONS` up to 3 by hand, insert a show) migrates to the new version with the show's `missing_ignored = 0` and an empty `tmdb_episodes`.

- [ ] **Step 2:** `cd server && bun test test/missing.test.ts test/db.test.ts` — fails (module not found).
- [ ] **Step 3: Implement** V4, the `Repo` methods and `missing.ts` as specified above.
- [ ] **Step 4:** `cd server && bun test && bunx tsc --noEmit` — all pass.
- [ ] **Step 5: Commit** `feat(server): stored TMDB episode lists and the rule for a missing episode`.

### Task 2: The checker that keeps the episode lists current

**Files:**
- Create: `server/src/library/missingChecker.ts`
- Modify: `server/src/library/scanner.ts` (export `applyTvDetails`), `server/src/metadata/tmdb.ts` (`TmdbTvDetails.status`), `server/src/http/deps.ts`, `server/src/server.ts`, `server/src/index.ts`, `server/src/http/routes/admin.ts` (the match route), `server/test/helpers.ts`, `server/test/http/helpers.ts`
- Test: `server/test/missingChecker.test.ts`

**Interfaces:**
- Consumes: Task 1's `Repo` methods, `startingPoint`, `localDate`.
- Produces:
  - `TmdbTvDetails.status?: string | null` (TMDB's `status`: "Returning Series", "Ended", "Canceled", ...).
  - `export function applyTvDetails(repo: Repo, showId: number, d: TmdbTvDetails): void` in `scanner.ts` (the body of today's private method, plus `tmdb_status: d.status ?? null`); `Scanner` calls it.
  - `export const AIRING_RECHECK_MS = 20 * 60 * 60 * 1000`, `ENDED_RECHECK_MS = 7 * 24 * 60 * 60 * 1000`, `MISSING_TICK_MS = 60 * 60 * 1000`.
  - `interface MissingStatus { state: "idle" | "checking"; checkedAt: number | null; lastError: string | null }`
  - `class MissingChecker { constructor(deps: { db: Database; repo: Repo; tmdb: Pick<TmdbClient, "tvDetails" | "tvSeason">; log: Logger; now?: () => number }); status(): MissingStatus; check(opts?: { force?: boolean }): Promise<MissingStatus> }` — a call made while a check runs returns that run's promise.
  - `Deps.missing: MissingChecker`, built in `buildDeps`.

What one run does, for every live, matched, not ignored show of the categories `tv` and `anime` that has a starting point:
1. It is **due** when `force`, or `missing_checked_at` is null, or older than `ENDED_RECHECK_MS` (status `Ended` or `Canceled`) or `AIRING_RECHECK_MS` (anything else).
2. When due: `tvDetails` then `applyTvDetails` (new seasons and the status arrive this way).
3. The seasons to hold are those of `repo.listSeasons` with `number >= max(1, starting season)` and `episode_count > 0`. A season is fetched (`tvSeason`, then `replaceTmdbEpisodes`) when it has no stored rows; or, when the show is due, when it is the highest of them or one of its stored rows has no air date or one after today.
4. When due and nothing threw: `setShowMissingChecked(id, now)`.

Errors: a `TMDB 404` (the message starts with `TMDB 404`, as in `scanner.ts`) is logged, the show is marked checked, the run goes on. Any other error (no key, network, timeout, 5xx) ends the run: `lastError` is its message, nothing stored is removed, later shows wait for the next run. A run that reaches the end sets `checkedAt = now` and `lastError = null`.

Wiring: in `index.ts`, `deps.scanner.onFinished(() => void deps.missing.check())` and `setInterval(() => void deps.missing.check(), MISSING_TICK_MS).unref()`. The timer goes through no HTTP route, so it does not count as TV activity. In the admin match route, the `show` branch also calls `repo.clearTmdbEpisodes(id)` and `repo.setShowMissingChecked(id, null)`: the old show's episode list must not outlive the match.

- [ ] **Step 1: Write the failing tests** in `server/test/missingChecker.test.ts` with `fakeTmdb()` (give it `status` and the season lists) and an injected clock:

```ts
test("first run fetches every season from the starting season on, also one without files", ...) // files in S02; S01,S02,S03 on TMDB → tvSeason called for 2 and 3, not 1
test("a second run within 20 hours asks TMDB nothing", ...)             // calls.tvDetails and calls.tvSeason unchanged
test("after 20 hours an airing show refetches its newest season and any with undated episodes", ...) // S02 complete+aired → not refetched; S03 refetched
test("an ended show waits 7 days", ...)
test("force rechecks now", ...)
test("a newly added older season is fetched without waiting", ...)      // file for S01 appears → S01 has no rows → fetched although not due
test("ignored, unmatched, hidden and movie-only entries are skipped", ...)
test("TMDB 404 for one show does not stop the run", ...)                // show A 404 → marked checked; show B still fetched
test("an unreachable TMDB ends the run and keeps what is stored", ...)  // tvDetails throws "TMDB request timed out" → lastError set, rows of every show unchanged, checkedAt unchanged
test("concurrent calls share one run", ...)                             // two check() calls → tvDetails once per show
test("re-matching a show clears its stored episodes", ...)              // POST /admin/api/match type show → listTmdbEpisodes(id) is []
```

- [ ] **Step 2:** `cd server && bun test test/missingChecker.test.ts` — fails.
- [ ] **Step 3: Implement** as specified. `test/http/helpers.ts` builds a `MissingChecker` over the same fake TMDB so every existing HTTP test keeps compiling.
- [ ] **Step 4:** `cd server && bun test && bunx tsc --noEmit` — all pass.
- [ ] **Step 5: Commit** `feat(server): a checker keeps the stored episode lists current (after scans and hourly, when a show is due)`.

### Task 3: Missing episodes on the admin page and in the show API

**Files:**
- Modify: `server/src/types.ts`, `server/src/http/routes/catalog.ts`, `server/src/http/routes/admin.ts`, `server/src/http/admin/logic.js`, `server/src/http/admin/logic.d.ts`, `server/src/http/admin/admin.js`, `server/src/http/admin/admin.css`
- Test: `server/test/http/admin.test.ts`, `server/test/http/catalog.test.ts`, `server/test/admin-logic.test.ts`

**Interfaces:**
- Consumes: `missingEpisodes`, `episodeRanges`, `localDate` (Task 1); `deps.missing` (Task 2).
- Produces (`types.ts`): `interface MissingSummary { count: number; ranges: string[] }`; `ShowDetail.missing?: MissingSummary` (present only when `count > 0`);
  `interface MissingReport { state: "idle" | "checking"; checkedAt: number | null; error: string | null; shows: { id: number; title: string; category: Category; count: number; ranges: string[]; newestAirDate: string }[]; ignored: { id: number; title: string }[] }` — `shows` ordered by `newestAirDate` descending, then title; `ignored` by title.
- Produces (routes): `GET /admin/api/missing` → `MissingReport`; `POST /admin/api/missing/check` → starts `deps.missing.check({ force: true })` without waiting, answers `202 { started: true }`; `PUT /admin/api/missing/shows/:id` with `{ ignored: boolean }` → `{ ok: true }` (400 on a non-boolean, 404 on an unknown show).
- Produces (`logic.js`, exported the way the file's other functions are): `missingCountLabel(n)` → `"1 episode"` / `"4 episodes"`; `shortDate("2026-12-12")` → `"12 Dec 2026"`; `missingAiredLabel(show)` → `"aired 20 Dec 2026"` for one episode, `"newest aired 12 Dec 2026"` for more; `missingCopyText(show)` → the title and each range on its own line with a plain hyphen: `"Severance S02E05-E08\nSeverance S03E01"`.

The admin view (name `missing`, label "Missing episodes", in `VIEWS` after `review`) follows the sketch in the spec, section "The admin page": heading, the lead "What has aired and is not on this computer. Episodes you watched and deleted, and seasons from before you started, are left out.", "Last checked …" with the button "Check now" ("Checking…" and disabled while `state` is `checking`), the error as a notice when `error` is set ("Couldn't reach TMDB for the last check: <error>. The list below is from the check before."), one panel per show with its count, ranges, aired label and the buttons "Copy" (toast "Copied") and "Ignore", a collapsed "Ignored shows (N)" with "Watch again" per show, and "Nothing is missing." when `shows` is empty. The menu entry shows the number of shows with anything missing, the way "Needs a look" shows its count, hidden at 0. The page loads the report at start, when a scan ends, when the view opens, and every 5 seconds while the view is open and `state` is `checking`.

- [ ] **Step 1: Write the failing tests.**
  - `admin.test.ts`: the report for two shows (order by newest air date, counts, ranges, an ignored show listed under `ignored` and not under `shows`); `PUT .../shows/:id {ignored:true}` then `{ignored:false}` moves it there and back; `POST .../check` answers 202 and `fakeTmdb.calls.tvDetails` rises; with the fake TMDB throwing, a following `GET` has `error` set and the same `shows` as before; the routes answer 403 from a non-loopback address like the other admin routes.
  - `catalog.test.ts`: `GET /api/shows/:id` carries `missing: { count: 4, ranges: ["S02E05–E08"] }` for the seeded show, and has no `missing` key for a show with nothing missing and for an ignored one.
  - `admin-logic.test.ts`: the four functions with the values in the Interfaces block; `shortDate` of an unparsable string returns it unchanged.
- [ ] **Step 2:** `cd server && bun test test/http/admin.test.ts test/http/catalog.test.ts test/admin-logic.test.ts` — the new tests fail.
- [ ] **Step 3: Implement** the types, routes, logic functions and the view.
- [ ] **Step 4:** `cd server && bun test && bunx tsc --noEmit` — all pass. Then run `bun run dev` with a scratch `PANTRY_DATA_DIR`, open `http://localhost:8765/admin#/missing`, and look at the view with an empty and a seeded database (seed `tmdb_episodes` by hand with `sqlite3` or a scratch script); note in the report what was looked at.
- [ ] **Step 5: Commit** `feat(server): "Missing episodes" on the admin page; the show API says how many are missing`.

### Task 4: A film knows its collection

**Files:**
- Modify: `server/src/db/schema.ts` (append `V5`), `server/src/library/repo.ts`, `server/src/metadata/tmdb.ts`, `server/src/library/scanner.ts`, `server/test/helpers.ts`
- Test: `server/test/scanner.test.ts`, `server/test/repo.test.ts`

**Interfaces:**
- Produces (schema V5): table `collections(id INTEGER PRIMARY KEY, name TEXT NOT NULL, poster_path TEXT, backdrop_path TEXT)` (`id` is TMDB's collection id); columns `items.collection_id INT`, `items.release_date TEXT`, `items.collection_checked_at INT`. `ItemRow` and `ITEM_META` gain the three.
- Produces: `TmdbMovieDetails.belongs_to_collection?: { id: number; name: string; poster_path: string | null; backdrop_path: string | null } | null`.
- Produces (`Repo`): `upsertCollection(c: { id: number; name: string; poster_path: string | null; backdrop_path: string | null }): void`; `getCollection(id: number): CollectionRow | null`; `listCollectionMovies(category: string, collectionId: number): ItemRow[]` (live films only).

`matchMovie` stores the collection (upsert, then `collection_id`, or null), `release_date` (TMDB's `release_date`, null when empty) and `collection_checked_at = now` with the rest of the film's metadata. `syncMovie` also backfills: a film with a `tmdb_id` and `collection_checked_at IS NULL` gets one `movieDetails` call that stores the same three fields and nothing else; a `TMDB 404` marks it checked, any other error is logged and leaves it for the next scan.

- [ ] **Step 1: Write the failing tests** in `scanner.test.ts`: a new film in a collection ends with `collection_id`, `release_date` and a `collections` row; a film without one ends with `collection_id` null and `collection_checked_at` set; an already matched film (seeded with `tmdb_id`, `collection_checked_at` null) is backfilled by the next scan with exactly one `movieDetails` call and its title untouched; a second scan makes no further call; a film re-matched through `POST /admin/api/match` ends with the new film's collection. In `repo.test.ts`: `listCollectionMovies` leaves out deleted films and other categories.
- [ ] **Step 2:** `cd server && bun test test/scanner.test.ts test/repo.test.ts` — the new tests fail.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** `cd server && bun test && bunx tsc --noEmit` — all pass.
- [ ] **Step 5: Commit** `feat(server): a film remembers its TMDB collection and release date`.

### Task 5: Genres on the section page, the genre filter, the random film

**Files:**
- Modify: `server/src/types.ts`, `server/src/http/routes/catalog.ts`, `server/src/http/deps.ts` (`random?: () => number`), `server/test/http/helpers.ts`
- Test: `server/test/http/catalog.test.ts`

**Interfaces:**
- Produces (`types.ts`): `interface GenreCount { name: string; count: number }`; `CategoryPage.genres?: GenreCount[]`; `CategoryPage.random?: boolean`; `Row.key` stays `'continue' | 'recent' | 'all'`.
- Produces (routes):
  - `GET /api/categories/:category` always carries `genres`: every genre of the section's shows and films with the number of titles that have it, most titles first, then by name. The `movies` category carries `random: true` when the answer's `all` row has at least one film (alone or inside a collection). `GET /api/home` carries neither.
  - `GET /api/categories/:category?genre=<name>`: `rows` is a single row `{ key: "all", title: <name>, cards }` holding the titles with that genre in today's "All" order; `genres` is unchanged by the filter; an unknown genre gives an empty row, not an error.
  - `GET /api/movies/random?genre=<name>&not=<item id>` → an `ItemSummary`, or `404 { error: "No movies" }`. Candidates are the live films of the `movies` category (of that genre when given). The pick is from those with no progress (no playback row, or not watched and position 0); when there are none, from all. `not` is left out of the pool whenever another candidate exists. `Deps.random` (default `Math.random`) chooses.

- [ ] **Step 1: Write the failing tests** in `catalog.test.ts`: the genre list and its order for a seeded section (a show with `["Drama","Sci-Fi & Fantasy"]`, one with `["Drama"]`, a film with `["Action"]` in `movies`); `?genre=Sci-Fi%20%26%20Fantasy` returns that one show in a single `all` row and the full `genres`; `?genre=Nope` returns an empty row; `home` has no `genres`; `random` is true for `movies` with a film and absent for `tv` and for an empty `movies`; the random route returns an unwatched, unstarted film while one exists (with `random` forced to 0 and to 0.99), falls back to watched ones, honours `genre`, never returns `not` when two films exist, returns the only film even when it is `not`, and answers 404 with no films; a request without the token is 401.
- [ ] **Step 2:** `cd server && bun test test/http/catalog.test.ts` — the new tests fail.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** `cd server && bun test && bunx tsc --noEmit` — all pass.
- [ ] **Step 5: Commit** `feat(server): section pages list their genres and can be narrowed to one; a random film`.

### Task 6: Collection cards and the collection page on the server

**Files:**
- Modify: `server/src/types.ts`, `server/src/http/routes/catalog.ts`, `server/src/http/routes/playback.ts`
- Test: `server/test/http/catalog.test.ts`, `server/test/http/playback.test.ts`

**Interfaces:**
- Consumes: Task 4's `Repo` methods; Task 5's page shape.
- Produces (`types.ts`): `interface CollectionSummary { id: number; category: Category; title: string; poster: string | null; backdrop: string | null; filmCount: number; unwatchedCount: number; addedAt: number }`; `Card` gains `{ kind: 'collection'; collection: CollectionSummary }`; `interface CollectionDetail { collection: CollectionSummary; films: ItemSummary[]; resume: ItemSummary }`.
- Produces (routes):
  - `GET /api/categories/:category?collections=1` (with or without `genre`): in the `all` row, the films of a collection that has two or more live films in that category are replaced by one collection card, sorted by its title among the other cards. `continue` and `recent` keep single films. Under a genre, the collection is there when any of its films in the category has the genre. **Without `collections=1` the answer has no collection card at all.**
  - `GET /api/categories/:category/collections/:id` → `CollectionDetail`: the category's live films of the collection by `release_date` (oldest first; films without one last, by year, then title); `resume` is the first film that is not watched, else the first film; `404 { error: "Collection not found" }` with fewer than two films.
  - `POST /api/categories/:category/collections/:id/watched` with `{ watched: boolean }` marks every one of those films (the same write `POST /api/items/:id/watched` does), answers `{ ok: true }`; 404 as above.
  - `poster` and `backdrop` come from the `collections` row; a missing poster falls back to the first film's. `title` is the row's `name` as TMDB gives it. `addedAt` is the newest film's.

- [ ] **Step 1: Write the failing tests.** `catalog.test.ts`: three films of collection 119 and one loose film seeded in `movies`: without the parameter the `all` row is four item cards and `JSON.stringify(page)` has no `"kind":"collection"`; with `collections=1` it is one collection card (`filmCount: 3`, `unwatchedCount` right after one film is marked watched) and the loose film, in title order; `recent` and `continue` hold item cards only; a collection with one live film stays an item card; `?collections=1&genre=Adventure` holds the collection when only one of its films has the genre; the detail route's order with two films released the same year on different dates, `resume` before and after films are watched, 404 after two of three films are deleted, 404 for another category. `playback.test.ts`: the watched route marks and unmarks all three and nothing else.
- [ ] **Step 2:** `cd server && bun test test/http/catalog.test.ts test/http/playback.test.ts` — the new tests fail.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** `cd server && bun test && bunx tsc --noEmit` — all pass.
- [ ] **Step 5: Commit** `feat(server): collection cards for an app that asks for them, and the collection page`.

### Task 7: TV — the missing line on the show page

**Files:**
- Modify: `tv/app/src/main/kotlin/app/pixelpantry/tv/api/ApiModels.kt`, `.../ui/show/ShowViewModel.kt`, `.../ui/show/ShowScreen.kt`, `.../di/AppContainer.kt` (where `showStrings` is built), `tv/app/src/main/res/values/strings.xml`
- Test: `tv/app/src/test/kotlin/app/pixelpantry/tv/ui/show/ShowViewModelTest.kt`, `.../api/ApiClientTest.kt`

**Interfaces:**
- Consumes: `ShowDetail.missing` from Task 3.
- Produces: `data class MissingSummary(val count: Int, val ranges: List<String>)`; `ShowDetail.missing: MissingSummary? = null`; `ShowViewModel.Strings.missing: (count: Int, ranges: String) -> String`; `UiState.Loaded.missingLine: String? = null`; `internal fun missingRangesText(ranges: List<String>): String` — the first three joined with `", "`, followed by `" …"` when there are more.
- Strings: plurals `show_missing` — one: `1 episode not on the PC: %2$s`, other: `%1$d episodes not on the PC: %2$s`.

The line sits under the show's facts line in `Header`, in the secondary text colour; a movie page and a show without `missing` have none.

- [ ] **Step 1: Write the failing tests.** `ShowViewModelTest`: a show with `MissingSummary(4, listOf("S02E05–E08"))` loads with `missingLine == "4 episodes not on the PC: S02E05–E08"` (through a `Strings` whose `missing` formats exactly that); without `missing` it is null; `missingRangesText(listOf("a","b","c","d")) == "a, b, c …"`. `ApiClientTest`: a show JSON with and without the `missing` object decodes.
- [ ] **Step 2:** `cd tv && ./gradlew :app:testDebugUnitTest --tests "*ShowViewModelTest" --tests "*ApiClientTest"` — the new tests fail.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** `cd tv && ./gradlew :app:testDebugUnitTest` — all pass.
- [ ] **Step 5: Commit** `feat(tv): the show page says which episodes are not on the PC`.

### Task 8: TV — genre chips, "Random movie", "Another one"

**Files:**
- Create: `tv/app/src/main/kotlin/app/pixelpantry/tv/ui/home/GenreMemory.kt`, `.../ui/home/GenreChips.kt`
- Modify: `.../api/ApiModels.kt`, `.../api/ApiClient.kt`, `.../ui/home/HomeViewModel.kt`, `.../ui/home/HomeScreen.kt`, `.../ui/show/ShowViewModel.kt`, `.../ui/show/ShowScreen.kt`, `.../ui/nav/NavGraph.kt`, `.../di/AppContainer.kt`, `tv/app/src/main/res/values/strings.xml`
- Test: `.../ui/home/HomeViewModelTest.kt`, `.../ui/show/ShowViewModelTest.kt`, `.../api/ApiClientTest.kt`

**Interfaces:**
- Consumes: Task 5's routes.
- Produces (models, client): `data class GenreCount(val name: String, val count: Int)`; `CategoryPage.genres: List<GenreCount>? = null`, `CategoryPage.random: Boolean = false`; `suspend fun category(c: String, genre: String? = null): CategoryPage`; `suspend fun randomMovie(genre: String?, not: Int?): ItemSummary?` (null on 404).
- Produces: `class GenreMemory { fun get(category: String): String?; fun set(category: String, genre: String?) }` — in memory only, one instance in `AppContainer`.
- Produces (`HomeViewModel`): `UiState.Loaded` gains `genres: List<GenreCount> = emptyList()`, `genre: String? = null`, `random: Boolean = false`; `fun selectGenre(name: String?)`; `fun randomMovie()`; `NavEvent.Movie` gains `random: Boolean = false, genre: String? = null`.
- Produces (nav): `Routes.MOVIE = "movie/{id}?random={random}&genre={genre}"`, `Routes.movie(id: Int, random: Boolean = false, genre: String? = null)`; `ShowViewModel.Factory` takes `random: RandomPick?` (`data class RandomPick(val genre: String?)`); `UiState.Loaded.another: Boolean = false`; `fun another()`; `NavEvent.Replace(itemId: Int, genre: String?)`, which `NavGraph` turns into a navigation to the new film's route with the current movie route popped, so BACK from any offered film lands on Movies.
- Strings: `genre_all` "All", `random_movie` "Random movie", `random_another` "Another one", `random_none` "No films to pick from".

Behaviour: chips are shown when the page has two or more genres ("All", then `name count` each); the button "Random movie" leads the row when `random` is true, and is shown even without chips. Choosing a chip stores it in `GenreMemory` and loads `category(c, genre)`; "All" clears it. A remembered genre that the loaded page's `genres` no longer has is dropped and the page loaded again without it. `randomMovie()` asks `api.randomMovie(genre, null)` and emits `NavEvent.Movie(id, random = true, genre)`; null shows the toast `random_none`. On the movie page opened that way the button "Another one" follows the existing buttons; `another()` asks `api.randomMovie(genre, not = this film)` and emits `Replace`. Focus: entering the page still lands on the cards as today; UP from the first card row reaches the chip row, DOWN returns to the card that had focus.

- [ ] **Step 1: Write the failing tests.** `HomeViewModelTest`: a page with three genres loads them into `Loaded`; `selectGenre("Sci-Fi & Fantasy")` calls `category("tv", "Sci-Fi & Fantasy")` and remembers it for a second view model of the same category but not for another category; a remembered genre missing from the page is cleared with one more load; a page without `genres` (older server) gives `genres` empty and `random` false; `randomMovie()` emits `Movie(id, true, genre)` and toasts when the client returns null. `ShowViewModelTest`: with `RandomPick("Drama")` the loaded film has `another == true` and `another()` calls `randomMovie("Drama", not = id)` and emits `Replace`; without it `another` is false. `ApiClientTest`: `category("tv", "Sci-Fi & Fantasy")` requests `/api/categories/tv?genre=Sci-Fi%20%26%20Fantasy` (the `&` encoded); `randomMovie` sends `genre` and `not` only when set and returns null on 404.
- [ ] **Step 2:** `cd tv && ./gradlew :app:testDebugUnitTest --tests "*HomeViewModelTest" --tests "*ShowViewModelTest" --tests "*ApiClientTest"` — the new tests fail.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** `cd tv && ./gradlew :app:testDebugUnitTest :app:assembleDebug` — all pass.
- [ ] **Step 5: Commit** `feat(tv): genre chips on the section pages; "Random movie" and "Another one"`.

### Task 9: TV — the collection card and the collection page

**Files:**
- Create: `tv/app/src/main/kotlin/app/pixelpantry/tv/ui/collection/CollectionViewModel.kt`, `.../ui/collection/CollectionScreen.kt`
- Modify: `.../api/ApiModels.kt`, `.../api/ApiClient.kt`, `.../ui/home/HomeViewModel.kt`, `.../ui/home/HomeScreen.kt`, `.../ui/nav/NavGraph.kt`, `.../di/AppContainer.kt`, `tv/app/src/main/res/values/strings.xml`, and whichever of `.../ui/components/*` and `.../ui/show/ShowScreen.kt` must give up a private composable so the collection page can reuse it
- Test: `.../ui/collection/CollectionViewModelTest.kt`, `.../ui/home/HomeViewModelTest.kt`, `.../api/ApiClientTest.kt`

**Interfaces:**
- Consumes: Task 6's routes; Task 8's `category(c, genre)`.
- Produces (models, client): `data class CollectionSummary(val id: Int, val category: String, val title: String, val poster: String?, val backdrop: String?, val filmCount: Int, val unwatchedCount: Int, val addedAt: Long)`; `Card.CollectionCard(val collection: CollectionSummary)` with `@SerialName("collection")`; `data class CollectionDetail(val collection: CollectionSummary, val films: List<ItemSummary>, val resume: ItemSummary)`; `category(...)` now always sends `collections=1`; `suspend fun collection(category: String, id: Int): CollectionDetail`; `suspend fun setCollectionWatched(category: String, id: Int, watched: Boolean)`.
- Produces: `Routes.COLLECTION = "collection/{category}/{id}"`, `Routes.collection(category: String, id: Int)`; `HomeViewModel.NavEvent.Collection(category: String, id: Int)`; `HomeViewModel.CardTarget.Collection(id: Int, category: String, title: String, watched: Boolean)`.
- Produces: `CollectionViewModel(api, category, id, toaster, strings, reconnect)` with `UiState.Loading | Error(message) | Unreachable(baseUrl, pairingRequired) | Loaded(detail: CollectionDetail, primaryLabel: String)`, `fun primaryAction()`, `fun open(film: ItemSummary)`, `fun markWatched(film: ItemSummary, watched: Boolean)`, `fun playFromStart(film: ItemSummary)`, `fun deleteFromPc(film: ItemSummary)`, `fun onResume()`, and `NavEvent.Player(itemId: Int, fromStart: Boolean) | Movie(itemId: Int) | Back`.
- Strings: plurals `collection_films` ("1 film" / "%d films"), `collection_unwatched` ("%d unwatched"), `collection_play` ("Play %s"), `collection_resume` ("Resume %s"), `menu_mark_all_watched` ("Mark all watched"), `menu_mark_all_unwatched` ("Mark all unwatched").

Behaviour: the card uses the poster card with the collection's title, the film count, and the unwatched badge a show card has; OK opens the collection page; its long-press menu has only "Mark all watched" or "Mark all unwatched" (by `unwatchedCount == 0`). The page follows the show page's layout as in the spec's sketch: backdrop, title, "3 films · 1 unwatched", the main button ("Play <film>" for `resume`, "Resume <film>" when it is in progress; when every film is watched it plays `resume`, the first film, from the start), then the films in the server's order with poster, year, runtime and watched or progress state. OK on a film opens its movie page; its long-press menu is the one film cards have on Home (mark watched or unwatched, play from start, delete from PC, with the same confirmation). `onResume` reloads; when the reload answers 404 the page emits `Back`. Every `when` over `Card` in the app handles the new kind.

- [ ] **Step 1: Write the failing tests.** `CollectionViewModelTest`: loads into `Loaded` with `primaryLabel == "Play The Two Towers"` when the first film is watched; `"Resume …"` when `resume` is in progress; all watched → `primaryAction()` emits `Player(firstId, fromStart = true)`; otherwise `Player(resumeId, false)`; `open(film)` emits `Movie(id)`; a 404 on `onResume()` emits `Back`; another failure keeps the loaded page and toasts; `markWatched` writes and reloads. `HomeViewModelTest`: opening a collection card emits `Collection("movies", 119)`; its menu target is `CardTarget.Collection` with `watched` from `unwatchedCount`; marking it calls `setCollectionWatched`. `ApiClientTest`: a page with a `"kind":"collection"` card decodes; `category("movies")` requests `collections=1`; `collection("movies", 119)` requests `/api/categories/movies/collections/119`.
- [ ] **Step 2:** `cd tv && ./gradlew :app:testDebugUnitTest --tests "*CollectionViewModelTest" --tests "*HomeViewModelTest" --tests "*ApiClientTest"` — the new tests fail.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** `cd tv && ./gradlew :app:testDebugUnitTest :app:assembleDebug` — all pass.
- [ ] **Step 5: Commit** `feat(tv): a collection is one card in Movies and opens a page of its films`.

### Task 10: Documents

**Files:**
- Modify: `README.md`, `server/README.md` (stage your own hunks only), `server/scripts/README.win.txt`, `server/docs/tv-client-notes.md`

- [ ] **Step 1:** `README.md`, "What it does": the Library bullet gains the genre chips, "Random movie" and collections ("films of one TMDB collection, two or more on the disk, are one card"); a new bullet **Missing episodes** with the rule in one sentence (aired, not on the disk, not watched; nothing from before the first episode that was ever on the disk) and where it is (admin page, "Missing episodes"; a line on the TV's show page).
- [ ] **Step 2:** `server/README.md`: the menu list in "First run on Windows" gains "Missing episodes"; a new section "Missing episodes" with the rule, the starting point, "Ignore", when TMDB is asked (after a scan and hourly, a show every 20 hours, an ended one every 7 days) and that pages never wait for TMDB. `README.win.txt`, "The admin page afterwards": one entry for "Missing episodes" in the same plain words.
- [ ] **Step 3:** `server/docs/tv-client-notes.md`: the route table gains `GET /movies/random`, the collection routes, and the `genre` and `collections` parameters of `GET /categories/:category`; a new note **Old and new apps**: an app must send `collections=1` to get collection cards, because a card kind it does not know fails its whole page; new fields are optional and absent on older servers.
- [ ] **Step 4:** Check every label and number written in these documents against the code (`grep` the strings in `admin.js`, `strings.xml`, the constants in `missingChecker.ts`).
- [ ] **Step 5: Commit** `docs: missing episodes, genre filter, random movie and collections`.

### Task 11: The whole thing in the emulator

**Files:** none committed (a scratch seeding script and screenshots stay outside the repository).

Follow the emulator recipe in `tv/README.md` ("Emulator") and the project's e2e notes: generated sample media through `server/node_modules/ffmpeg-static/ffmpeg`, a scratch data folder, `PANTRY_DATA_DIR=<dir> bun run dev` in `server/`, the AVD `pantry_tv`, the server typed in as `10.0.2.2:8765`. No TMDB key is available here, so after the first scan a scratch script writes what TMDB would have given straight into the scratch database: `tmdb_id`, `genres` and `tmdb_status` for the shows, `tmdb_episodes` rows, a `collections` row and `collection_id` / `release_date` for two of three films. Use the emulator only if none is running; stop it and the server afterwards, and uninstall nothing that was there before.

- [ ] **Step 1: Library.** One show with files S01E01, S01E02, S01E04 and stored episodes S01E01 to E06 (E06 dated in the future); a second show with other genres; three films, two of them in one collection, with different genres.
- [ ] **Step 2: Admin page** in a browser: "Missing episodes" lists the first show with `S01E03` and `S01E05`, not E06; "Copy" puts `"<title> S01E03\n<title> S01E05"` on the clipboard; "Ignore" moves it under "Ignored shows" and "Watch again" brings it back; the menu count follows; "Check now" with no key shows the error notice and keeps the list.
- [ ] **Step 3: TV, show page:** the line "2 episodes not on the PC: S01E03, S01E05". Then add a file for S01E03, rescan, and the line says "1 episode not on the PC: S01E05".
- [ ] **Step 4: TV, chips:** on TV Shows the chips appear, a genre narrows the page to a single grid, "All" restores the rows, the choice survives leaving the section and coming back, and is gone after the app is force-stopped and started. Focus with the remote: UP from the first row reaches the chips, DOWN returns to the same card.
- [ ] **Step 5: TV, random:** "Random movie" opens a film page with "Another one"; pressing it shows a different film; BACK from there lands on Movies.
- [ ] **Step 6: TV, collection:** Movies shows one collection card and one film card; the card opens the page with the two films in release order; the main button plays the first unwatched one; after it is marked watched the button names the second; deleting one film from its own page and pressing BACK lands on Movies, where both remaining films are ordinary cards.
- [ ] **Step 7: The installed app.** An app from before this plan against the same server: `server/dist/cache/tv-app/tv-app.apk` is one when its `tv-app.meta` says version 0.1.54 or lower (release-signed, so `adb uninstall app.pixelpantry.tv` first, and install the debug build again afterwards). Movies lists the three films one by one, the section pages have no chips, and every page loads. If that file is gone or newer, say so in the report and rely on Task 6's test; do not check out an older commit in this working tree.
- [ ] **Step 8:** Write what was seen, step by step, in the task report; anything that could not be checked is named as such. No commit.
