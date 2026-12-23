import { expect, test } from "bun:test";
import { buildApp } from "../../src/http/app";
import { reportProgress, setTrackChoice, setWatched } from "../../src/playback/progress";
import { makeDeps, NOW, request, seedMovie, seedShow, TEST_SERVER_ID } from "./helpers";

const MIN = 60 * 1000;

function setup() {
  const deps = makeDeps();
  return { deps, app: buildApp(deps) };
}

function play(deps: ReturnType<typeof makeDeps>, itemId: number, position: number, at: number) {
  reportProgress(deps.db, { itemId, position, duration: 1000, now: at });
}

function setAddedAt(deps: ReturnType<typeof makeDeps>, itemId: number, at: number) {
  deps.db.run("UPDATE files SET added_at = ? WHERE item_id = ?", [at, itemId]);
}

test("home continue row is ordered by last played with a reason", async () => {
  const { deps, app } = setup();
  const movie = seedMovie(deps.repo, "Heat");
  const show = seedShow(deps.repo, { title: "Lost", category: "tv", seasons: [[1, 2]] });
  play(deps, movie, 300, NOW + 1 * MIN); // resume
  play(deps, show.itemIds[0]![0]!, 950, NOW + 2 * MIN); // watched -> next is S1E2

  const r = await request(app, "/api/home");
  expect(r.status).toBe(200);
  expect(r.json.category).toBe("home");
  const cont = r.json.rows.find((row: any) => row.key === "continue");
  expect(cont.cards.map((c: any) => [c.kind, c.item.id, c.reason])).toEqual([
    ["item", show.itemIds[0]![1], "next"],
    ["item", movie, "resume"],
  ]);
  expect(cont.cards[1].item.progress).toEqual({ position: 300, duration: 1000, watched: false });
  expect(cont.cards[0].item.progress).toBeNull();
});

test("home recent row mixes shows and movies by newest file first", async () => {
  const { deps, app } = setup();
  const old = seedShow(deps.repo, { title: "Lost", category: "tv", seasons: [[1, 2]] });
  const movie = seedMovie(deps.repo, "Heat");
  const anime = seedShow(deps.repo, { title: "Naruto", category: "anime", seasons: [[1]] });
  setAddedAt(deps, movie, NOW + 2);
  setAddedAt(deps, anime.itemIds[0]![0]!, NOW + 1);
  setAddedAt(deps, old.itemIds[0]![1]!, NOW + 3); // new episode bubbles the show up

  const r = await request(app, "/api/home");
  const recent = r.json.rows.find((row: any) => row.key === "recent");
  expect(recent.cards.map((c: any) => (c.kind === "show" ? `show:${c.show.title}` : `item:${c.item.title}`))).toEqual([
    "show:Lost", "item:Heat", "show:Naruto",
  ]);
  expect(recent.cards[0].show).toMatchObject({ episodeCount: 2, unwatchedCount: 2, addedAt: NOW + 3, matched: false });
});

test("category all row is sorted A-Z case-insensitively and excludes hidden shows", async () => {
  const { deps, app } = setup();
  seedShow(deps.repo, { title: "zeta", category: "tv", seasons: [[1]] });
  seedShow(deps.repo, { title: "Alpha", category: "tv", seasons: [[1]] });
  seedShow(deps.repo, { title: "beta", category: "tv", seasons: [[1]] });
  const hidden = seedShow(deps.repo, { title: "Gone", category: "tv", seasons: [[1]] });
  seedShow(deps.repo, { title: "Bleach", category: "anime", seasons: [[1]] });
  deps.repo.setShowDeleted(hidden.showId, NOW);

  const r = await request(app, "/api/categories/tv");
  expect(r.status).toBe(200);
  expect(r.json.category).toBe("tv");
  expect(r.json.rows.map((row: any) => row.key)).toEqual(["continue", "recent", "all"]);
  const all = r.json.rows.find((row: any) => row.key === "all");
  expect(all.cards.map((c: any) => c.show.title)).toEqual(["Alpha", "beta", "zeta"]);
});

test("movies category lists movie items A-Z", async () => {
  const { deps, app } = setup();
  seedMovie(deps.repo, "Zodiac");
  seedMovie(deps.repo, "alien");
  const r = await request(app, "/api/categories/movies");
  const all = r.json.rows.find((row: any) => row.key === "all");
  expect(all.cards.map((c: any) => [c.kind, c.item.title])).toEqual([["item", "alien"], ["item", "Zodiac"]]);
});

test("unknown category is 404", async () => {
  const { app } = setup();
  const r = await request(app, "/api/categories/music");
  expect(r.status).toBe(404);
  expect(r.json).toEqual({ error: expect.any(String) });
});

test("show detail orders seasons with Specials last and picks resume", async () => {
  const { deps, app } = setup();
  const show = seedShow(deps.repo, { title: "Lost", category: "tv", seasons: [[2, 1], [1]] });
  const special = deps.repo.insertItem(
    { type: "episode", category: "tv", show_id: show.showId, season_number: 0, episode_number: 1, parsed_title: "Lost", title: "Lost S0E1" },
    NOW,
  );
  deps.repo.setFileItem(
    deps.repo.upsertFile({
      rel_path: "tv/Lost/S0E1.mkv", category: "tv", size: 1, mtime: NOW, parsed: null, item_id: null, duration: 1,
      audio_tracks: null, subtitle_tracks: null, probe_error: null, added_at: NOW, deleted_at: null,
    }),
    special,
  );
  deps.repo.upsertSeason(show.showId, 1, { name: "Season One", poster_path: "/s1.jpg" });
  deps.repo.upsertSeason(show.showId, 0, { name: "Extras" });

  const r = await request(app, `/api/shows/${show.showId}`);
  expect(r.status).toBe(200);
  expect(r.json.seasons.map((s: any) => [s.number, s.name])).toEqual([[1, "Season One"], [2, "Season 2"], [0, "Specials"]]);
  expect(r.json.seasons[0].poster).toBe("/api/images/w500/s1.jpg");
  expect(r.json.seasons[0].episodes.map((e: any) => e.episode)).toEqual([1, 2]);
  const s1e1 = show.itemIds[0]![1]!;
  const s1e2 = show.itemIds[0]![0]!;
  expect(r.json.resume.id).toBe(s1e1); // first unwatched

  setWatched(deps.db, s1e1, true, NOW);
  expect((await request(app, `/api/shows/${show.showId}`)).json.resume.id).toBe(s1e2);

  const s2e1 = show.itemIds[1]![0]!;
  play(deps, s2e1, 300, NOW + MIN);
  const after = await request(app, `/api/shows/${show.showId}`);
  expect(after.json.resume.id).toBe(s2e1); // continue-watching entry wins
  expect(after.json.show).toMatchObject({ id: show.showId, title: "Lost", episodeCount: 4, unwatchedCount: 3 });
});

test("show detail counts the show's live files", async () => {
  const { deps, app } = setup();
  const show = seedShow(deps.repo, { title: "Lost", category: "tv", seasons: [[1, 2, 3]] });
  const [e1, e2] = show.itemIds[0]!;
  const extra = deps.repo.upsertFile({
    rel_path: "tv/Lost/S1E1.1080p.mkv", category: "tv", size: 1, mtime: NOW, parsed: null, item_id: null, duration: 1,
    audio_tracks: null, subtitle_tracks: null, probe_error: null, added_at: NOW, deleted_at: null,
  });
  deps.repo.setFileItem(extra, e1!);
  deps.repo.setFileDeleted(deps.repo.filesForItem(e2!)[0]!.id, NOW);
  deps.repo.hideEmpty(NOW);
  expect((await request(app, `/api/shows/${show.showId}`)).json.fileCount).toBe(3);
});

test("GET /api/info identifies the server, uncached", async () => {
  const { app } = setup();
  const r = await request(app, "/api/info");
  expect(r.status).toBe(200);
  expect(r.json).toEqual({ name: "Pixel Pantry", version: "1", serverId: TEST_SERVER_ID });
  expect(r.headers.get("Cache-Control")).toBe("no-store");
});

test("show detail is 404 for missing or hidden shows", async () => {
  const { deps, app } = setup();
  const show = seedShow(deps.repo, { title: "Lost", category: "tv", seasons: [[1]] });
  deps.repo.setShowDeleted(show.showId, NOW);
  expect((await request(app, `/api/shows/${show.showId}`)).status).toBe(404);
  expect((await request(app, "/api/shows/9999")).status).toBe(404);
  expect((await request(app, "/api/shows/abc")).status).toBe(400);
});

test("item detail next/prev cross the season boundary and are null at the end", async () => {
  const { deps, app } = setup();
  const twelve = Array.from({ length: 12 }, (_, i) => i + 1);
  const show = seedShow(deps.repo, { title: "Lost", category: "tv", seasons: [twelve, [1]] });
  const s1e11 = show.itemIds[0]![10]!;
  const s1e12 = show.itemIds[0]![11]!;
  const s2e1 = show.itemIds[1]![0]!;

  const r = await request(app, `/api/items/${s1e12}`);
  expect(r.status).toBe(200);
  expect(r.json.streamUrl).toBe(`/api/items/${s1e12}/stream`);
  expect(r.json.next.id).toBe(s2e1);
  expect(r.json.prev.id).toBe(s1e11);
  expect(r.json.item).toMatchObject({ showTitle: "Lost", season: 1, episode: 12, type: "episode" });

  const end = await request(app, `/api/items/${s2e1}`);
  expect(end.json.next).toBeNull();
  expect(end.json.prev.id).toBe(s1e12);
  expect((await request(app, `/api/items/${show.itemIds[0]![0]}`)).json.prev).toBeNull();
});

test("item detail reports the newest file, tracks and choices; movies have no next/prev", async () => {
  const { deps, app } = setup();
  const movie = seedMovie(deps.repo, "Heat");
  const newer = deps.repo.upsertFile({
    rel_path: "movies/Heat.1080p.mkv", category: "movies", size: 4242, mtime: NOW, parsed: null, item_id: null,
    duration: 1, audio_tracks: null, subtitle_tracks: null, probe_error: null, added_at: NOW + 5, deleted_at: null,
  });
  deps.repo.setFileItem(newer, movie);
  deps.repo.setFileProbe(newer, {
    duration: 1,
    audio: [{ index: 1, codec: "aac", language: "eng", title: null, channels: 2, default: true, forced: false }],
    subtitles: [{ index: 3, codec: "subrip", language: "est", title: "Estonian", default: false, forced: false }],
  }, null);
  setTrackChoice(deps.db, movie, { subtitle: "embedded:3", audio: "1" });

  const r = await request(app, `/api/items/${movie}`);
  expect(r.status).toBe(200);
  expect(r.json).toMatchObject({
    fileName: "Heat.1080p.mkv", fileSize: 4242, next: null, prev: null, subtitleChoice: "embedded:3", audioChoice: "1",
  });
  expect(r.json.audio).toEqual([{ index: 1, codec: "aac", language: "eng", title: null, channels: 2, default: true, forced: false }]);
  expect(r.json.subtitles).toEqual([{ id: "embedded:3", label: "Estonian", lang: "est", url: null, format: "embedded" }]);
  expect(r.json.item).toMatchObject({ type: "movie", showId: null, addedAt: NOW + 5 });
});

test("item detail is 404 for missing or hidden items", async () => {
  const { deps, app } = setup();
  const movie = seedMovie(deps.repo, "Heat");
  deps.repo.setItemDeleted(movie, NOW);
  expect((await request(app, `/api/items/${movie}`)).status).toBe(404);
  expect((await request(app, "/api/items/9999")).status).toBe(404);
});

test("search is case-insensitive and trims; empty q returns empty lists", async () => {
  const { deps, app } = setup();
  seedShow(deps.repo, { title: "Breaking Bad", category: "tv", seasons: [[1]] });
  seedMovie(deps.repo, "Bad Boys");
  seedMovie(deps.repo, "Heat");

  const r = await request(app, "/api/search?q=%20bAD%20");
  expect(r.status).toBe(200);
  expect(r.json.shows.map((s: any) => s.title)).toEqual(["Breaking Bad"]);
  expect(r.json.movies.map((m: any) => m.title)).toEqual(["Bad Boys"]);

  expect((await request(app, "/api/search?q=%20%20")).json).toEqual({ shows: [], movies: [] });
  expect((await request(app, "/api/search")).json).toEqual({ shows: [], movies: [] });
});

test("api responses carry Cache-Control: no-store, including errors", async () => {
  const { app } = setup();
  expect((await request(app, "/api/home")).headers.get("cache-control")).toBe("no-store");
  const missing = await request(app, "/api/nope");
  expect(missing.status).toBe(404);
  expect(missing.json).toEqual({ error: "Not found" });
  expect(missing.headers.get("cache-control")).toBe("no-store");
  expect((await request(app, "/api/items/9999")).headers.get("cache-control")).toBe("no-store");
});

test("unexpected errors become a logged 500 JSON response", async () => {
  const { deps, app } = setup();
  deps.db.close();
  const r = await request(app, "/api/home");
  expect(r.status).toBe(500);
  expect(r.json).toEqual({ error: expect.any(String) });
  expect(deps.log.recent().some((l) => l.includes("ERROR"))).toBe(true);
});

function seedMissingShow(deps: ReturnType<typeof makeDeps>, title: string, have: number[], aired: string[]) {
  const { showId } = seedShow(deps.repo, { title, category: "tv", seasons: [[], have] });
  deps.repo.updateShowMeta(showId, { tmdb_id: 1000 + showId });
  deps.repo.replaceTmdbEpisodes(showId, 2, aired.map((air_date, i) => ({ episode: i + 1, title: null, air_date })));
  return showId;
}

test("show detail says how many episodes are missing, only when some are", async () => {
  const { deps, app } = setup();
  const days = Array.from({ length: 8 }, (_, i) => `2022-01-${String(i + 1).padStart(2, "0")}`);
  const sev = seedMissingShow(deps, "Severance", [1, 2, 3, 4], days);
  const full = seedMissingShow(deps, "Complete", [1, 2], days.slice(0, 2));
  const gone = seedMissingShow(deps, "Abandoned", [1], days.slice(0, 3));
  deps.repo.setShowMissingIgnored(gone, true);
  const missing = async (id: number) => (await request(app, `/api/shows/${id}`)).json;
  expect((await missing(sev)).missing).toEqual({ count: 4, ranges: ["S02E05–E08"] });
  expect("missing" in (await missing(full))).toBe(false);
  expect("missing" in (await missing(gone))).toBe(false);
});

function setGenres(deps: ReturnType<typeof makeDeps>, table: "shows" | "items", id: number, genres: string[]) {
  deps.db.run(`UPDATE ${table} SET genres = ? WHERE id = ?`, [JSON.stringify(genres), id]);
}

function genreSetup() {
  const { deps, app } = setup();
  const lost = seedShow(deps.repo, { title: "Lost", category: "tv", seasons: [[1]] });
  const dark = seedShow(deps.repo, { title: "Dark", category: "tv", seasons: [[1]] });
  const heat = seedMovie(deps.repo, "Heat");
  setGenres(deps, "shows", lost.showId, ["Drama", "Sci-Fi & Fantasy"]);
  setGenres(deps, "shows", dark.showId, ["Drama"]);
  setGenres(deps, "items", heat, ["Action"]);
  return { deps, app, lost, dark, heat };
}

test("a category page lists its genres, most titles first, then by name", async () => {
  const { deps, app, heat } = genreSetup();
  const m2 = seedMovie(deps.repo, "Ronin");
  setGenres(deps, "items", m2, ["Action", "Thriller"]);
  const tv = await request(app, "/api/categories/tv");
  expect(tv.json.genres).toEqual([
    { name: "Drama", count: 2 },
    { name: "Sci-Fi & Fantasy", count: 1 },
  ]);
  const movies = await request(app, "/api/categories/movies");
  expect(movies.json.genres).toEqual([
    { name: "Action", count: 2 },
    { name: "Thriller", count: 1 },
  ]);
  expect(heat).toBeGreaterThan(0);
});

test("?genre= narrows the page to one all row and leaves genres unchanged", async () => {
  const { app, lost } = genreSetup();
  const r = await request(app, "/api/categories/tv?genre=Sci-Fi%20%26%20Fantasy");
  expect(r.json.rows).toHaveLength(1);
  expect(r.json.rows[0]).toMatchObject({ key: "all", title: "Sci-Fi & Fantasy" });
  expect(r.json.rows[0].cards.map((c: any) => c.show.id)).toEqual([lost.showId]);
  expect(r.json.genres).toEqual([
    { name: "Drama", count: 2 },
    { name: "Sci-Fi & Fantasy", count: 1 },
  ]);
});

test("an unknown genre gives an empty row, not an error", async () => {
  const { app } = genreSetup();
  const r = await request(app, "/api/categories/tv?genre=Nope");
  expect(r.status).toBe(200);
  expect(r.json.rows).toEqual([{ key: "all", title: "Nope", cards: [] }]);
});

test("home carries no genres and no random; a page without genre keeps its three rows", async () => {
  const { app } = genreSetup();
  const home = await request(app, "/api/home");
  expect(home.json.genres).toBeUndefined();
  expect(home.json.random).toBeUndefined();
  const tv = await request(app, "/api/categories/tv");
  expect(tv.json.rows.map((r: any) => r.key)).toEqual(["continue", "recent", "all"]);
});

test("random is true for movies with a film, absent for tv and for empty movies, and follows the genre", async () => {
  const { app } = genreSetup();
  expect((await request(app, "/api/categories/movies")).json.random).toBe(true);
  expect((await request(app, "/api/categories/tv")).json.random).toBeUndefined();
  expect((await request(app, "/api/categories/movies?genre=Action")).json.random).toBe(true);
  expect((await request(app, "/api/categories/movies?genre=Nope")).json.random).toBeUndefined();
  const empty = setup();
  expect((await request(empty.app, "/api/categories/movies")).json.random).toBeUndefined();
});

test("the random film prefers unstarted films, whatever the random number", async () => {
  for (const n of [0, 0.99]) {
    const { deps, app } = setup();
    deps.random = () => n;
    const seen = seedMovie(deps.repo, "Seen");
    const started = seedMovie(deps.repo, "Started");
    const fresh = seedMovie(deps.repo, "Fresh");
    play(deps, seen, 950, NOW);
    play(deps, started, 300, NOW);
    const r = await request(app, "/api/movies/random");
    expect(r.status).toBe(200);
    expect(r.json.id).toBe(fresh);
  }
});

test("the random film falls back to all films when every one has progress", async () => {
  const { deps, app } = setup();
  deps.random = () => 0;
  const a = seedMovie(deps.repo, "Alpha");
  play(deps, a, 950, NOW);
  expect((await request(app, "/api/movies/random")).json.id).toBe(a);
});

test("the random film honours genre and never returns not when another exists", async () => {
  const { deps, app, heat } = genreSetup();
  const ronin = seedMovie(deps.repo, "Ronin");
  setGenres(deps, "items", ronin, ["Action"]);
  const other = seedMovie(deps.repo, "Amelie");
  setGenres(deps, "items", other, ["Comedy"]);
  for (const n of [0, 0.5, 0.99]) {
    deps.random = () => n;
    const g = await request(app, "/api/movies/random?genre=Action");
    expect([heat, ronin]).toContain(g.json.id);
    const nt = await request(app, `/api/movies/random?genre=Action&not=${heat}`);
    expect(nt.json.id).toBe(ronin);
  }
});

test("the random film returns the only film even when it is not, and 404 with none", async () => {
  const { deps, app } = setup();
  expect((await request(app, "/api/movies/random")).status).toBe(404);
  expect((await request(app, "/api/movies/random")).json).toEqual({ error: "No movies" });
  const only = seedMovie(deps.repo, "Only");
  expect((await request(app, `/api/movies/random?not=${only}`)).json.id).toBe(only);
  expect((await request(app, "/api/movies/random?genre=Nope")).status).toBe(404);
});

test("the random film needs the token", async () => {
  const { app } = setup();
  const r = await request(app, "/api/movies/random", { headers: { Authorization: "Bearer wrong" } });
  expect(r.status).toBe(401);
});

test("the random film is not the one just shown while another film exists, even if it is the only unstarted one", async () => {
  for (const n of [0, 0.99]) {
    const { deps, app } = setup();
    deps.random = () => n;
    const fresh = seedMovie(deps.repo, "Fresh");
    const seen = seedMovie(deps.repo, "Seen");
    play(deps, seen, 950, NOW);
    const r = await request(app, `/api/movies/random?not=${fresh}`);
    expect(r.json.id).toBe(seen);
  }
});

// --- movie collections ---

type TestDeps = ReturnType<typeof makeDeps>;

/** A film of collection `collection`; `date` is its release date, `tmdb` its TMDB id (null = matched by hand). */
function seedFilm(deps: TestDeps, title: string, collection: number | null, date: string | null, tmdb: number | null = 1000 + title.length) {
  const id = seedMovie(deps.repo, title);
  deps.db.run("UPDATE items SET collection_id = ?, release_date = ?, tmdb_id = ? WHERE id = ?", [collection, date, tmdb, id]);
  return id;
}

function lotrSetup() {
  const { deps, app } = setup();
  deps.repo.upsertCollection({ id: 119, name: "The Lord of the Rings Collection", poster_path: "/lotr.jpg", backdrop_path: "/lotr-bd.jpg" });
  const fellowship = seedFilm(deps, "The Fellowship of the Ring", 119, "2001-12-19");
  const towers = seedFilm(deps, "The Two Towers", 119, "2002-12-18");
  const king = seedFilm(deps, "The Return of the King", 119, "2003-12-17");
  const heat = seedFilm(deps, "Heat", null, "1995-12-15");
  return { deps, app, fellowship, towers, king, heat };
}

const allCards = (json: any) => json.rows.find((row: any) => row.key === "all").cards;
const label = (c: any) => (c.kind === "collection" ? `collection:${c.collection.title}` : `item:${c.item.title}`);

test("without collections=1 the films come one by one and no card is a collection", async () => {
  const { app } = lotrSetup();
  const r = await request(app, "/api/categories/movies");
  expect(allCards(r.json).map(label)).toEqual([
    "item:Heat", "item:The Fellowship of the Ring", "item:The Return of the King", "item:The Two Towers",
  ]);
  expect(JSON.stringify(r.json)).not.toContain('"kind":"collection"');
  const g = await request(app, "/api/categories/movies?genre=Adventure");
  expect(JSON.stringify(g.json)).not.toContain('"kind":"collection"');
  expect(JSON.stringify((await request(app, "/api/home")).json)).not.toContain('"kind":"collection"');
});

test("collections=1 turns the films of a collection into one card among the others by title", async () => {
  const { deps, app, fellowship } = lotrSetup();
  setWatched(deps.db, fellowship, true, NOW);
  const r = await request(app, "/api/categories/movies?collections=1");
  const cards = allCards(r.json);
  expect(cards.map(label)).toEqual(["item:Heat", "collection:The Lord of the Rings Collection"]);
  expect(cards[1].collection).toMatchObject({
    id: 119, category: "movies", title: "The Lord of the Rings Collection", filmCount: 3, unwatchedCount: 2,
    poster: expect.stringContaining("/lotr.jpg"), backdrop: expect.stringContaining("/lotr-bd.jpg"),
  });
  expect(r.json.rows.find((row: any) => row.key === "recent").cards.map((c: any) => c.kind)).toEqual(["item", "item", "item", "item"]);
  expect(r.json.rows.find((row: any) => row.key === "continue").cards.every((c: any) => c.kind === "item")).toBe(true);
  expect(r.json.random).toBe(true);
});

test("a collection's addedAt is its newest film's and its poster falls back to the first film's", async () => {
  const { deps, app, towers } = lotrSetup();
  deps.repo.upsertCollection({ id: 119, name: "The Lord of the Rings Collection", poster_path: null, backdrop_path: null });
  deps.db.run("UPDATE items SET poster_path = '/first.jpg' WHERE title = 'The Fellowship of the Ring'");
  setAddedAt(deps, towers, NOW + 500);
  const r = await request(app, "/api/categories/movies?collections=1");
  const col = allCards(r.json)[1].collection;
  expect(col.addedAt).toBe(NOW + 500);
  expect(col.poster).toContain("/first.jpg");
  expect(col.backdrop).toBeNull();
});

test("random stays true when every film sits inside a collection", async () => {
  const { deps, app, heat } = lotrSetup();
  deps.repo.setItemDeleted(heat, NOW);
  const r = await request(app, "/api/categories/movies?collections=1");
  expect(allCards(r.json).map((c: any) => c.kind)).toEqual(["collection"]);
  expect(r.json.random).toBe(true);
});

test("a collection with one live film stays an item card", async () => {
  const { deps, app, towers, king } = lotrSetup();
  deps.repo.setItemDeleted(towers, NOW);
  deps.repo.setItemDeleted(king, NOW);
  const r = await request(app, "/api/categories/movies?collections=1");
  expect(allCards(r.json).map(label)).toEqual(["item:Heat", "item:The Fellowship of the Ring"]);
});

test("a film without a tmdb id is never part of a collection", async () => {
  const { deps, app, king } = lotrSetup();
  deps.db.run("UPDATE items SET tmdb_id = NULL WHERE id = ?", [king]);
  const r = await request(app, "/api/categories/movies?collections=1");
  expect(allCards(r.json).map(label)).toEqual([
    "item:Heat", "collection:The Lord of the Rings Collection", "item:The Return of the King",
  ]);
  expect(allCards(r.json)[1].collection.filmCount).toBe(2);
  const d = await request(app, "/api/categories/movies/collections/119");
  expect(d.json.films.map((f: any) => f.id)).not.toContain(king);
  deps.db.run("UPDATE items SET tmdb_id = NULL WHERE collection_id = 119");
  expect((await request(app, "/api/categories/movies/collections/119")).status).toBe(404);
});

test("collections=1 under a genre keeps the collection when one of its films has the genre", async () => {
  const { deps, app, towers, heat } = lotrSetup();
  setGenres(deps, "items", towers, ["Adventure"]);
  setGenres(deps, "items", heat, ["Action"]);
  const r = await request(app, "/api/categories/movies?collections=1&genre=Adventure");
  expect(r.json.rows).toHaveLength(1);
  expect(r.json.rows[0]).toMatchObject({ key: "all", title: "Adventure" });
  expect(r.json.rows[0].cards.map(label)).toEqual(["collection:The Lord of the Rings Collection"]);
  // the genre counts stay film by film
  expect(r.json.genres).toEqual([{ name: "Action", count: 1 }, { name: "Adventure", count: 1 }]);
  const other = await request(app, "/api/categories/movies?collections=1&genre=Action");
  expect(other.json.rows[0].cards.map(label)).toEqual(["item:Heat"]);
});

test("the collection page lists the films by release date, films without one last", async () => {
  const { deps, app, fellowship, towers, king } = lotrSetup();
  // two films of one year on different dates, one with no date but an older year, one with no date or year
  const a = seedFilm(deps, "Zed", 119, "2003-01-05");
  const b = seedFilm(deps, "Alpha", 119, "2003-06-01");
  const c = seedFilm(deps, "Undated Old", 119, null);
  const d = seedFilm(deps, "Undated New", 119, null);
  deps.db.run("UPDATE items SET year = 1999 WHERE id = ?", [c]);
  deps.db.run("UPDATE items SET year = 2010 WHERE id = ?", [d]);
  const r = await request(app, "/api/categories/movies/collections/119");
  expect(r.status).toBe(200);
  expect(r.json.films.map((f: any) => f.id)).toEqual([fellowship, towers, a, b, king, c, d]);
  expect(r.json.collection).toMatchObject({ id: 119, filmCount: 7, unwatchedCount: 7 });
});

test("resume is the first unwatched film, else the first film", async () => {
  const { deps, app, fellowship, towers, king } = lotrSetup();
  const url = "/api/categories/movies/collections/119";
  expect((await request(app, url)).json.resume.id).toBe(fellowship);
  setWatched(deps.db, fellowship, true, NOW);
  expect((await request(app, url)).json.resume.id).toBe(towers);
  setWatched(deps.db, towers, true, NOW);
  setWatched(deps.db, king, true, NOW);
  const all = await request(app, url);
  expect(all.json.resume.id).toBe(fellowship);
  expect(all.json.collection.unwatchedCount).toBe(0);
});

test("the collection page is 404 with fewer than two films, for another category and for a bad id", async () => {
  const { deps, app, towers, king } = lotrSetup();
  expect((await request(app, "/api/categories/tv/collections/119")).status).toBe(404);
  expect((await request(app, "/api/categories/nope/collections/119")).status).toBe(404);
  expect((await request(app, "/api/categories/movies/collections/abc")).status).toBe(400);
  expect((await request(app, "/api/categories/movies/collections/555")).json).toEqual({ error: "Collection not found" });
  deps.repo.setItemDeleted(towers, NOW);
  expect((await request(app, "/api/categories/movies/collections/119")).status).toBe(200);
  deps.repo.setItemDeleted(king, NOW);
  const r = await request(app, "/api/categories/movies/collections/119");
  expect(r.status).toBe(404);
  expect(r.json).toEqual({ error: "Collection not found" });
});
