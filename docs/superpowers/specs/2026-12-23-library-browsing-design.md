# Library round: missing episodes, genre filter, random movie, movie collections — design

Date: 2026-12-23
Status: draft, waiting for the owner's approval

## Intent

Four additions to how the library is looked at. They come from the feature
list the owner chose on 2026-12-18; the player round before this one was
dropped (subtitle appearance and playback speed are not wanted).

- **Missing episodes.** The owner gets episodes by torrent, on a computer.
  He wants to see which episodes of the shows he follows have aired and are
  not on the disk, so he knows what to fetch. Watched episodes are sometimes
  deleted to make room, so "not on the disk" alone is not "missing": an
  episode that was watched and then deleted must not be listed. A show of
  which only season 3 was ever on the disk is taken to have been watched up
  to there (owner's words): seasons 1 and 2 are not missing.
- **Genre filter** and **random movie.** Help with choosing what to watch
  from the TV.
- **Movie collections.** Films that belong together (the three "The Lord of
  the Rings" films) should look "like series" (owner's words): one card in
  Movies that opens a page with the films in order.

## Goals

1. The admin page has a list of missing episodes, per show, that can be used
   as a download worksheet. The TV's show page says how many episodes are not
   on the disk.
2. A TV section page (TV Shows, Anime, Movies) can be narrowed to one genre.
3. The Movies page can offer a film to watch at random.
4. Films of one TMDB collection, when two or more of them are on the disk,
   appear in Movies as one card that opens a collection page.

## Non-goals

- Downloading anything, or talking to a torrent client or an indexer.
- Listing films of a collection that are not on the disk. (A later round
  could add them to the worksheet; not now.)
- Missing specials (season 0), and missing episodes of shows the server could
  not match with TMDB.
- Hand-made collections, renaming or editing a collection, sorting options,
  filtering by more than one genre at once, filtering Home or Search.
- Autoplay from one film of a collection to the next.
- Translating genre names: they are shown as TMDB gives them in English
  ("Action & Adventure" for shows, "Action" for films).

## Anti-goals

- A worksheet full of episodes the owner does not want: watched-and-deleted
  ones, seasons from before he started, shows he gave up. If the list is
  noisy it will not be read.
- A new server that breaks the TV app already installed. The owner may answer
  "Later" to the app update, so the installed app must keep working against
  the new server for as long as he likes.
- More TMDB traffic on every page load. Pages are answered from what the
  server already has stored.

## What exists today (2026-12-23)

- Shows and movie items carry `genres` (a JSON list of names) in the
  database; `ShowSummary.genres` reaches the TV and the show page shows them.
  `ItemSummary` (films) does not carry genres.
- `GET /api/categories/:category` answers `CategoryPage { rows }` with the
  rows `continue`, `recent`, `all`; a row holds cards of kind `show` or
  `item`. The TV decodes the card kind as a closed set (`Card` in
  `tv/.../api/ApiModels.kt`): **an unknown kind fails the whole page** in the
  installed app. Unknown *fields* are ignored (`ignoreUnknownKeys = true`).
- `seasons.episode_count` is stored from TMDB's show details. The scanner
  calls `tvSeason` (episodes with `air_date`) only for seasons that have
  files. Show data is refreshed weekly and unmatched episodes are retried
  daily, both only when a scan runs (at start, when files change, by hand);
  there is no timer. TMDB answers for shows are cached 12 hours.
- A deleted episode keeps its `items` row (`deleted_at`), and `playback`
  (with `watched`) is a table of its own keyed by item id, so "was here, was
  watched, is gone" can be told from "was never here".
- TMDB's `/3/movie/{id}` answer contains `belongs_to_collection` (`id`,
  `name`, `poster_path`, `backdrop_path`, or null). The server fetches that
  answer already and stores the raw body in `tmdb_cache`, but reads no
  collection from it.
- The admin page's menu is a list of views in
  `server/src/http/admin/admin.js` ("Needs a look" shows a count next to its
  name).
- A film card opens the movie page (`Routes.MOVIE`); a show card opens the
  show page (`ui/show/ShowScreen.kt`).

## 1. Missing episodes

### What counts as missing

For a show in TV Shows or Anime that is matched with TMDB, an episode of
season 1 or higher is **missing** when all of these hold:

1. TMDB gives it an air date, and that date is today or earlier.
2. No file of it is on the disk (a file that covers several episodes covers
   each of them).
3. It is not marked watched.
4. It is not before the show's **starting point**: the earliest season and
   episode the server has ever had a file for, deleted ones included.
   Everything before the starting point is taken as watched elsewhere.
5. The show is not ignored (below).

So: gaps inside what is on the disk, and aired episodes after the newest one,
are missing. An episode deleted without being watched is missing again (it
may have been a bad file). A show whose files are all gone, all watched, with
newer episodes aired: the newer ones are missing, which is the point.

Anime is numbered through `absoluteToSeasonEpisode` today; an anime episode
counts as on the disk when its file was mapped to that TMDB season and
episode. Shows whose files could not be mapped are left out rather than
guessed at.

### Keeping it current

The server has to know the episode lists of every season from the starting
point on, also seasons with no file yet (a new season that started airing).
That is learned from TMDB as part of a scan and, new, by a check that runs
once a day by itself, so a PC that is simply left on learns about this week's
episode without a file changing. A show TMDB reports as ended does not need
the daily check; the existing weekly refresh is enough for it.

The result is stored. The admin page and the TV read the stored result and
never wait for TMDB.

### The admin page

A new menu entry, "Missing episodes", after "Needs a look", with the number of
shows that have any next to it.

```
Missing episodes
What has aired and is not on this computer. Episodes you watched and
deleted, and seasons from before you started, are left out.
Last checked today 09:12                              [ Check now ]

Severance                                   4 episodes     [Copy] [Ignore]
  S02E05–E08      newest aired 12 Dec 2026

Frieren: Beyond Journey's End               1 episode      [Copy] [Ignore]
  S01E17          aired 20 Dec 2026

▸ Ignored shows (2)
```

- Shows are ordered by the air date of their newest missing episode, newest
  first: what just came out is on top.
- Episodes are written as ranges per season (`S02E05–E08`, `S03E01`,
  `S03E04–E05`).
- "Copy" puts the show's title and its ranges on the clipboard as plain
  text, one range per line (`Severance S02E05-E08`), to paste into a search.
- "Ignore" takes the show off the list and stops the daily check for it; it
  moves under "Ignored shows", where "Watch again" brings it back. This is
  for a show the owner gave up or gets elsewhere.
- Nothing missing: "Nothing is missing." and the time of the last check.

### The TV

The show page gets one line under the show's facts when anything is missing:
"4 episodes not on the PC: S02E05–E08". More than three ranges are cut with
"…". No other screen changes; the TV has no list of all missing episodes
(the downloading happens at a computer).

## 2. Genre filter

On the TV Shows, Anime and Movies pages a row of chips sits above the card
rows: "All" first, then the genres that occur in that section, most titles
first. Home and Search have none.

```
[ All ]  [ Drama 14 ]  [ Comedy 9 ]  [ Sci-Fi & Fantasy 7 ]  [ Crime 5 ] …

Continue watching
…
```

- With "All" the page is as it is today.
- With a genre chosen, the page shows a single grid: every title of the
  section with that genre, in the order of today's "All" row. The "Continue
  watching" and "Recently added" rows are not shown while a genre is chosen.
- One genre at a time. The choice is kept per section while the app runs and
  is back at "All" after the app is started afresh.
- A collection (section 4) counts for a genre when any of its films on the
  disk has it.
- A section with fewer than two genres shows no chip row.

## 3. Random movie

The Movies page's chip row starts with a button, "Random movie" (it is there
even when the genre chips are not).

- It picks one film at random and opens that film's page. The pick is among
  films that are neither watched nor in progress; when there is none, among
  all films. With a genre chosen, among that genre only.
- The movie page opened this way has one more button, "Another one", which
  swaps the page for another pick (never the same film twice in a row when
  there are two or more to pick from). BACK goes to Movies, not back through
  the films that were offered.
- Films inside a collection are picked as films; the collection is not a
  candidate itself.
- No films in the section (or none in the chosen genre): the button is not
  shown.

## 4. Movie collections

### Which films form a collection

A film belongs to the collection TMDB names for it. A collection is shown
when at least two of its films are on the disk; with one, that film stays an
ordinary film card. Films already in the library get their collection without
the owner doing anything: after the update, by the end of the first scan.
A film matched by hand on "Needs a look" follows the film it was matched to.

### In Movies

- In the "All" row (and in a genre's grid) the collection is one card: the
  collection's poster and name from TMDB ("The Lord of the Rings
  Collection"), with "3 films" and the unwatched count the way a show card
  has its episode count. Its films are not listed there on their own.
- It sorts by its name, among the films.
- "Continue watching" and "Recently added" keep showing the film itself, on
  Home and in Movies. Search finds the films, as today. History and stats do
  not change.
- The card's long-press menu: "Mark all watched" / "Mark all unwatched".
  There is no delete for a whole collection; a film is deleted from its own
  page as today.

### The collection page

Opened by the card. It follows the show page's layout:

```
THE LORD OF THE RINGS COLLECTION
3 films · 1 unwatched
[ ▶ Play The Two Towers ]

 [poster]  The Fellowship of the Ring   2001 · 2 h 58 min   ✓ watched
 [poster]  The Two Towers               2002 · 2 h 59 min
 [poster]  The Return of the King       2003 · 3 h 21 min
```

- Films on the disk, by release date, oldest first.
- The main button plays the first film that is not watched (resuming when it
  is in progress); when all are watched it plays the first film from the
  start.
- OK on a film opens that film's page (play, resume, mark watched, delete, as
  today). The film's long-press menu is the one film cards have today.
- When films are deleted and fewer than two remain, BACK from the film leads
  to Movies and the remaining film is an ordinary card again.

## Constraints

- **The installed TV app keeps working against the new server.** New fields
  are fine. A new card kind is not: collection cards (and anything else the
  old app cannot decode) go only to an app that asks for them, so the same
  request from the old app gets today's answer, with the films listed one by
  one.
- A new TV app meeting an older server (another household's, a rolled-back
  exe) must not break: no chips, no "Random movie", no collections, no
  missing line; everything else as today.
- Pages are answered from the database. No TMDB request on the way to an
  admin view or a TV page.
- TMDB traffic stays modest: the daily check asks only about shows that are
  matched, not ignored and not ended, and only for seasons from the starting
  point on; it uses the existing 12-hour cache.
- The daily check must not keep the computer awake and must not count as TV
  activity for keep-awake.
- Windows is the platform that matters (the owner's server). Nothing here is
  Windows-specific.
- UI and log text in English, in the words the pages already use ("on the
  PC", "Check for new files", "Needs a look").
- Database changes are migrations on top of the existing schema versions; an
  existing `data` folder is upgraded in place.

## Approaches

**Where missing episodes are worked out.** (a) At request time, from TMDB's
cached answers. No new storage, but the cache holds only seasons that have
files, expires after 12 hours, and a page load would wait for TMDB. (b)
Worked out when the scan or the daily check runs, and stored; pages read the
stored result. Chosen: (b), because the admin page and the TV must answer at
once and offline, and because the daily check has to exist anyway to notice
a new episode.

**How a collection is represented.** (a) As a fake show with the films as its
episodes: reuses the show page and the watched logic whole, but a film would
then be an episode everywhere (history, delete, next/previous in the player,
the category it is listed under), which is wrong in more places than it
helps. (b) The TV groups films by a collection field on each film: no new
endpoint, but grouping, counts, sorting and genre matching would be done
twice, and differently, on TV and server. (c) The server knows collections,
puts collection cards in the page and serves a collection page; films stay
films. Chosen: (c).

**Where the genre filter and the random pick happen.** On the TV from the
page it already has, or on the server by a parameter. Left to the builder
(see below); the behaviour above is what counts. The owner handed over the
how; these are my calls, not his decisions.

## Decided by the owner

- Missing means: aired, not on the disk, not watched; watched-and-deleted
  episodes are not missing.
- Seasons and episodes from before the first one that was ever on the disk
  are taken as watched.
- Collections look like series.
- No subtitle appearance settings and no playback speed (round 2 dropped).

## Proposed by me, for the owner to correct

- The worksheet lives on the admin page; the TV shows only a count on the
  show page.
- "Ignore" for a show, with a way back.
- The daily check, and leaving ended shows to the weekly refresh.
- Specials are never missing.
- Genre chips: one at a time, a single grid while chosen, not remembered
  across app starts.
- Random movie opens the film's page rather than playing it; "Another one".
- A collection needs two films on the disk; films not on the disk are not
  shown; no delete for a whole collection; "Recently added" and "Continue
  watching" keep showing single films.

## Left to the builder

- Tables and columns for the stored missing episodes, the ignored shows and
  the collections; how existing films get their collection (from the cached
  TMDB bodies or by asking again).
- The exact shape of the API additions and of the "app asks for collection
  cards" signal, within the constraints above.
- Whether the genre filter and the random pick are done by the server or the
  TV.
- How the daily check is scheduled, and what it does when TMDB cannot be
  reached (keep the last stored result; say so on the admin view).
- The look of the chips and of the collection page within the TV app's
  existing components and focus rules.

## Checking it

- Server tests for the missing rule: gaps, episodes after the newest file, a
  watched-and-deleted episode, an unwatched deleted one, the starting point
  (only season 3 on the disk), a multi-episode file, an unaired episode, a
  season with no files, specials, an ignored show, an unmatched show.
- Server tests that a request without the new signal gets a page the
  installed app can decode (no collection cards), and with it gets them.
- TV unit tests for the chip state, the random pick's rules and the
  collection page's main button.
- By hand in the emulator with a generated library (see the project's
  emulator recipe): the chips with the remote, "Random movie" and "Another
  one", a collection of two films, the missing line on a show page; and the
  admin view in a browser.
- On the real PC and TV, by the owner: the worksheet against his real shows,
  which is the only place its noise level can be judged.
