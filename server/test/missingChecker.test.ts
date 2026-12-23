import { expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { join } from "node:path";
import { openDb } from "../src/db/db";
import { buildApp } from "../src/http/app";
import { AIRING_RECHECK_MS, ENDED_RECHECK_MS, MissingChecker } from "../src/library/missingChecker";
import { Repo } from "../src/library/repo";
import { Logger } from "../src/log";
import type { TmdbSeason, TmdbTvDetails } from "../src/metadata/tmdb";
import { fakeTmdb, seedMovie, seedShow, tmpDir } from "./helpers";
import { makeDeps, request } from "./http/helpers";

const T0 = new Date(2026, 11, 23, 12).getTime();
const HOUR = 60 * 60 * 1000;

const details = (id: number, status: string, counts: number[]): TmdbTvDetails => ({
  id,
  name: `Show ${id}`,
  first_air_date: "2020-01-01",
  overview: "",
  poster_path: null,
  backdrop_path: null,
  vote_average: 7,
  genres: [],
  status,
  seasons: counts.map((n, i) => ({ season_number: i + 1, name: `Season ${i + 1}`, episode_count: n, poster_path: null })),
});

const season = (n: number, airDates: (string | null)[]): TmdbSeason => ({
  season_number: n,
  name: `Season ${n}`,
  poster_path: null,
  episodes: airDates.map((air_date, i) => ({
    id: n * 100 + i, episode_number: i + 1, name: `E${i + 1}`, overview: "", still_path: null, air_date, runtime: null,
  })),
});

function setup() {
  const db = openDb(":memory:");
  const repo = new Repo(db);
  const tmdb = fakeTmdb();
  const log = new Logger(join(tmpDir(), "server.log"));
  let clock = T0;
  const checker = new MissingChecker({ db, repo, tmdb, log, now: () => clock });
  /** A matched show with files in the given seasons (`seasons[i]` = episode numbers of season i + 1). */
  const addShow = (title: string, tmdbId: number, seasons: number[][], category: "tv" | "anime" = "tv") => {
    const { showId } = seedShow(repo, { title, category, seasons });
    repo.updateShowMeta(showId, { tmdb_id: tmdbId });
    return showId;
  };
  return { db, repo, tmdb, checker, addShow, advance: (ms: number) => (clock += ms), now: () => clock };
}

const PAST = "2020-02-01";
const FUTURE = "2030-01-01";
const stored = (repo: Repo, showId: number, seasonNo: number) =>
  repo.listTmdbEpisodes(showId).filter((e) => e.season === seasonNo);

test("first run fetches every season from the starting season on, also one without files", async () => {
  const { repo, tmdb, checker, addShow } = setup();
  const id = addShow("A", 10, [[], [1]]);
  tmdb.tvDetailsById[10] = details(10, "Returning Series", [2, 2, 2]);
  for (const n of [1, 2, 3]) tmdb.seasonsByIdAndNumber[`10:${n}`] = season(n, [PAST, PAST]);
  const st = await checker.check();
  expect(st).toMatchObject({ state: "idle", checkedAt: T0, lastError: null });
  expect(tmdb.calls.tvSeason).toBe(2);
  expect(stored(repo, id, 1)).toEqual([]);
  expect(stored(repo, id, 2)).toHaveLength(2);
  expect(stored(repo, id, 3)).toHaveLength(2);
  expect(repo.getShow(id)!.missing_checked_at).toBe(T0);
});

test("a second run within 20 hours asks TMDB nothing", async () => {
  const { tmdb, checker, addShow, advance } = setup();
  addShow("A", 10, [[1]]);
  tmdb.tvDetailsById[10] = details(10, "Returning Series", [2]);
  tmdb.seasonsByIdAndNumber["10:1"] = season(1, [PAST, PAST]);
  await checker.check();
  const before = { ...tmdb.calls };
  advance(AIRING_RECHECK_MS - HOUR);
  await checker.check();
  expect(tmdb.calls.tvDetails).toBe(before.tvDetails);
  expect(tmdb.calls.tvSeason).toBe(before.tvSeason);
});

test("after 20 hours an airing show refetches its newest season and any with undated episodes", async () => {
  const { tmdb, checker, addShow, advance } = setup();
  addShow("A", 10, [[1], [1], [1]]);
  tmdb.tvDetailsById[10] = details(10, "Returning Series", [1, 1, 1]);
  tmdb.seasonsByIdAndNumber["10:1"] = season(1, [PAST]);
  tmdb.seasonsByIdAndNumber["10:2"] = season(2, [PAST]);
  tmdb.seasonsByIdAndNumber["10:3"] = season(3, [PAST]);
  await checker.check();
  expect(tmdb.calls.tvSeason).toBe(3);
  advance(AIRING_RECHECK_MS + 1);
  await checker.check();
  // S01 and S02 are complete and aired; only the newest season (S03) is asked again
  expect(tmdb.calls.tvDetails).toBe(2);
  expect(tmdb.calls.tvSeason).toBe(4);
});

test("a season with an undated or future episode is refetched when the show is due", async () => {
  const { repo, tmdb, checker, addShow, advance } = setup();
  const id = addShow("A", 10, [[1], [1], [1]]);
  tmdb.tvDetailsById[10] = details(10, "Returning Series", [1, 1, 1]);
  tmdb.seasonsByIdAndNumber["10:1"] = season(1, [null]);
  tmdb.seasonsByIdAndNumber["10:2"] = season(2, [FUTURE]);
  tmdb.seasonsByIdAndNumber["10:3"] = season(3, [PAST]);
  await checker.check();
  expect(tmdb.calls.tvSeason).toBe(3);
  tmdb.seasonsByIdAndNumber["10:1"] = season(1, [PAST]);
  advance(AIRING_RECHECK_MS + 1);
  await checker.check();
  expect(tmdb.calls.tvSeason).toBe(6);
  expect(stored(repo, id, 1)[0]!.air_date).toBe(PAST);
});

test("an ended show waits 7 days", async () => {
  const { tmdb, checker, addShow, advance } = setup();
  addShow("A", 10, [[1]]);
  tmdb.tvDetailsById[10] = details(10, "Ended", [1]);
  tmdb.seasonsByIdAndNumber["10:1"] = season(1, [PAST]);
  await checker.check();
  advance(ENDED_RECHECK_MS - HOUR);
  await checker.check();
  expect(tmdb.calls.tvDetails).toBe(1);
  advance(2 * HOUR);
  await checker.check();
  expect(tmdb.calls.tvDetails).toBe(2);
});

test("force rechecks now", async () => {
  const { tmdb, checker, addShow } = setup();
  addShow("A", 10, [[1]]);
  tmdb.tvDetailsById[10] = details(10, "Ended", [1]);
  tmdb.seasonsByIdAndNumber["10:1"] = season(1, [PAST]);
  await checker.check();
  await checker.check({ force: true });
  expect(tmdb.calls.tvDetails).toBe(2);
});

test("a newly added older season is fetched without waiting", async () => {
  const { repo, tmdb, checker, addShow, advance } = setup();
  const id = addShow("A", 10, [[], [1]]);
  tmdb.tvDetailsById[10] = details(10, "Returning Series", [1, 1]);
  tmdb.seasonsByIdAndNumber["10:1"] = season(1, [PAST]);
  tmdb.seasonsByIdAndNumber["10:2"] = season(2, [PAST]);
  await checker.check();
  expect(stored(repo, id, 1)).toEqual([]);
  // a file for S01 appears: S01 now lies on or after the starting season and has no rows
  repo.insertItem(
    { type: "episode", category: "tv", show_id: id, season_number: 1, episode_number: 1, parsed_title: "A", title: "A S1E1" }, T0,
  );
  advance(HOUR);
  const before = tmdb.calls.tvDetails;
  await checker.check();
  expect(tmdb.calls.tvDetails).toBe(before);
  expect(stored(repo, id, 1)).toHaveLength(1);
});

/** Deletes every file of the show and hides what is left empty, as "Delete from PC" and every scan do. */
function deleteAllFiles(db: Database, repo: Repo, showId: number): void {
  db.run("UPDATE files SET deleted_at = ? WHERE item_id IN (SELECT id FROM items WHERE show_id = ?)", [T0, showId]);
  repo.hideEmpty(T0);
}

const watch = (db: Database, showId: number) =>
  db.run("INSERT INTO playback(item_id, watched) SELECT id, 1 FROM items WHERE show_id = ?", [showId]);

test("ignored, unmatched, deleted-unwatched and movie-only entries are skipped", async () => {
  const { db, repo, tmdb, checker, addShow } = setup();
  const ignored = addShow("Ignored", 1, [[1]]);
  repo.setShowMissingIgnored(ignored, true);
  seedShow(repo, { title: "Unmatched", category: "tv", seasons: [[1]] });
  const dropped = addShow("Dropped", 2, [[1]]);
  deleteAllFiles(db, repo, dropped);
  expect(repo.getShow(dropped)!.deleted_at).toBe(T0);
  seedMovie(repo, "Film");
  const noFiles = repo.insertShow({ category: "tv", parsed_key: "tv:nofiles", parsed_title: "N", title: "N" }, T0);
  repo.updateShowMeta(noFiles, { tmdb_id: 3 });
  const movies = repo.insertShow({ category: "movies", parsed_key: "movies:x", parsed_title: "M", title: "M" }, T0);
  repo.updateShowMeta(movies, { tmdb_id: 4 });
  await checker.check();
  expect(tmdb.calls.tvDetails).toBe(0);
  expect(tmdb.calls.tvSeason).toBe(0);
});

test("a show whose watched episodes were all deleted is still checked", async () => {
  const { db, repo, tmdb, checker, addShow } = setup();
  const id = addShow("A", 10, [[1, 2]]);
  watch(db, id);
  deleteAllFiles(db, repo, id);
  expect(repo.getShow(id)!.deleted_at).toBe(T0);
  tmdb.tvDetailsById[10] = details(10, "Returning Series", [3]);
  tmdb.seasonsByIdAndNumber["10:1"] = season(1, [PAST, PAST, PAST]);
  await checker.check();
  expect(tmdb.calls.tvDetails).toBe(1);
  expect(stored(repo, id, 1)).toHaveLength(3);
  expect(repo.getShow(id)!.missing_checked_at).toBe(T0);
});

test("a merged duplicate is not checked; the show it was merged into is checked once", async () => {
  const { db, repo, tmdb, checker, addShow } = setup();
  const id = addShow("A", 10, [[1]]);
  const alias = addShow("A 2024", 10, [[1]]);
  repo.mergeShowInto(alias, id, T0);
  watch(db, id);
  watch(db, alias);
  deleteAllFiles(db, repo, id);
  expect(repo.getShow(alias)!.deleted_at).toBe(T0);
  tmdb.tvDetailsById[10] = details(10, "Returning Series", [1]);
  tmdb.seasonsByIdAndNumber["10:1"] = season(1, [PAST]);
  await checker.check();
  expect(tmdb.calls.tvDetails).toBe(1);
  expect(repo.getShow(alias)!.missing_checked_at).toBeNull();
  expect(repo.getShow(id)!.missing_checked_at).toBe(T0);
});

test("TMDB 404 for one show does not stop the run", async () => {
  const { repo, tmdb, checker, addShow } = setup();
  const a = addShow("A", 10, [[1]]);
  const b = addShow("B", 11, [[1]]);
  // no details for 10: the fake answers "TMDB 404"
  tmdb.tvDetailsById[11] = details(11, "Returning Series", [1]);
  tmdb.seasonsByIdAndNumber["11:1"] = season(1, [PAST]);
  const st = await checker.check();
  expect(st.lastError).toBeNull();
  expect(repo.getShow(a)!.missing_checked_at).toBe(T0);
  expect(repo.getShow(b)!.missing_checked_at).toBe(T0);
  expect(stored(repo, b, 1)).toHaveLength(1);
});

test("an unreachable TMDB ends the run and keeps what is stored", async () => {
  const { repo, tmdb, checker, addShow, advance } = setup();
  const a = addShow("A", 10, [[1]]);
  const b = addShow("B", 11, [[1]]);
  tmdb.tvDetailsById[10] = details(10, "Returning Series", [1]);
  tmdb.tvDetailsById[11] = details(11, "Returning Series", [1]);
  tmdb.seasonsByIdAndNumber["10:1"] = season(1, [PAST]);
  tmdb.seasonsByIdAndNumber["11:1"] = season(1, [PAST]);
  await checker.check();
  const before = [a, b].map((id) => repo.listTmdbEpisodes(id));
  advance(AIRING_RECHECK_MS + 1);
  tmdb.tvDetails = async () => {
    throw new Error("TMDB request timed out");
  };
  const st = await checker.check();
  expect(st.lastError).toBe("TMDB request timed out");
  expect(st.checkedAt).toBe(T0);
  expect([a, b].map((id) => repo.listTmdbEpisodes(id))).toEqual(before);
  expect(repo.getShow(a)!.missing_checked_at).toBe(T0);
});

test("concurrent calls share one run", async () => {
  const { tmdb, checker, addShow } = setup();
  addShow("A", 10, [[1]]);
  addShow("B", 11, [[1]], "anime");
  for (const id of [10, 11]) {
    tmdb.tvDetailsById[id] = details(id, "Returning Series", [1]);
    tmdb.seasonsByIdAndNumber[`${id}:1`] = season(1, [PAST]);
  }
  const first = checker.check();
  expect(checker.status().state).toBe("checking");
  const second = checker.check();
  expect(second).toBe(first);
  await Promise.all([first, second]);
  expect(tmdb.calls.tvDetails).toBe(2);
  expect(checker.status().state).toBe("idle");
});

test("re-matching a show clears its stored episodes", async () => {
  const deps = makeDeps();
  const { showId } = seedShow(deps.repo, { title: "Mystery", category: "tv", seasons: [[1]] });
  deps.repo.updateShowMeta(showId, { tmdb_id: 1 });
  deps.repo.replaceTmdbEpisodes(showId, 1, [{ episode: 1, title: "x", air_date: PAST }]);
  deps.repo.setShowMissingChecked(showId, 5);
  deps.scanner.scan = () => Promise.resolve(deps.scanner.status());
  const app = buildApp(deps);
  const r = await request(
    app, "/admin/api/match",
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "show", id: showId, tmdbId: 555 }) },
    { remoteAddr: "127.0.0.1" },
  );
  expect(r.status).toBe(202);
  expect(deps.repo.listTmdbEpisodes(showId)).toEqual([]);
  expect(deps.repo.getShow(showId)!.missing_checked_at).toBeNull();
});

/** The match route on a show whose list is being fetched: TMDB answers only after the re-match. */
async function rematchDuring(gateOn: "tvDetails" | "tvSeason", due: boolean) {
  const deps = makeDeps();
  const { showId } = seedShow(deps.repo, { title: "Mystery", category: "tv", seasons: [[1], [1]] });
  deps.repo.updateShowMeta(showId, { tmdb_id: 1 });
  deps.repo.upsertSeason(showId, 1, { episode_count: 1 });
  deps.repo.upsertSeason(showId, 2, { episode_count: 1 });
  deps.repo.replaceTmdbEpisodes(showId, 1, [{ episode: 1, title: "old", air_date: PAST }]);
  // not due: only season 2, which has no rows yet, is fetched
  deps.repo.setShowMissingChecked(showId, due ? null : deps.now());
  deps.fakeTmdb.tvDetailsById[1] = details(1, "Returning Series", [1, 1]);
  deps.fakeTmdb.seasonsByIdAndNumber["1:1"] = season(1, [PAST]);
  deps.fakeTmdb.seasonsByIdAndNumber["1:2"] = season(2, [PAST]);
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  let asked = () => {};
  const askedYet = new Promise<void>((resolve) => (asked = resolve));
  const answer = (deps.fakeTmdb[gateOn] as (...a: number[]) => Promise<unknown>).bind(deps.fakeTmdb);
  (deps.fakeTmdb as any)[gateOn] = async (...a: number[]) => (asked(), await gate, answer(...a));
  deps.scanner.scan = () => Promise.resolve(deps.scanner.status());
  const app = buildApp(deps);
  const run = deps.missing.check();
  await askedYet;
  const r = await request(
    app, "/admin/api/match",
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "show", id: showId, tmdbId: 555 }) },
    { remoteAddr: "127.0.0.1" },
  );
  expect(r.status).toBe(202);
  release();
  await run;
  return { show: deps.repo.getShow(showId)!, rows: deps.repo.listTmdbEpisodes(showId) };
}

test("a re-match while the show's details are fetched is not undone", async () => {
  const { show, rows } = await rematchDuring("tvDetails", true);
  expect(show.tmdb_id).toBeNull();
  expect(show.title).toBe("Mystery");
  expect(rows).toEqual([]);
  expect(show.missing_checked_at).toBeNull();
});

test("a re-match while a season list is fetched stores nothing of the old show", async () => {
  const { show, rows } = await rematchDuring("tvSeason", false);
  expect(show.tmdb_id).toBeNull();
  expect(rows).toEqual([]);
  expect(show.missing_checked_at).toBeNull();
});
