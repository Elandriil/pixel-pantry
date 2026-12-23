import { expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../src/db/db";
import { episodeRanges, localDate, missingEpisodes, startingPoint } from "../src/library/missing";
import { Repo } from "../src/library/repo";

const TODAY = "2026-12-23";
const NOW = 1_600_000_000_000;

/** Season 2 as TMDB lists it: episodes 1 to 8 aired weekly up to 2026-12-20, 9 not aired yet, 10 undated. */
const SEASON_2 = [
  ...[1, 2, 3, 4, 5, 6, 7, 8].map((episode) => ({ episode, title: `Episode ${episode}`, air_date: `2026-11-${String(episode * 3 - 1).padStart(2, "0")}` })),
  { episode: 9, title: "Episode 9", air_date: "2026-12-27" },
  { episode: 10, title: "Episode 10", air_date: null },
];
SEASON_2[7]!.air_date = "2026-12-20";

function setup() {
  const db = openDb(":memory:");
  const repo = new Repo(db);
  const showId = repo.insertShow({ category: "tv", parsed_key: "tv:x", parsed_title: "X", title: "X" }, NOW);
  repo.updateShowMeta(showId, { tmdb_id: 42 });
  repo.replaceTmdbEpisodes(showId, 2, SEASON_2);
  return { db, repo, showId };
}

/** An episode item; `file: false` leaves it without a file, `deleted` hides the item (and its file). */
function episode(
  db: Database, repo: Repo, showId: number, season: number, ep: number,
  o: { end?: number; file?: boolean; deleted?: boolean; watched?: boolean } = {},
): number {
  const id = repo.insertItem(
    { type: "episode", category: "tv", show_id: showId, season_number: season, episode_number: ep, episode_end: o.end ?? null, parsed_title: "X", title: `X S${season}E${ep}` },
    NOW,
  );
  if (o.file !== false) {
    const fileId = repo.upsertFile({
      rel_path: `tv/X/S${season}E${ep}.mkv`, category: "tv", size: 1, mtime: 1, parsed: null, item_id: null, duration: null,
      audio_tracks: null, subtitle_tracks: null, probe_error: null, added_at: NOW, deleted_at: o.deleted ? NOW : null,
    });
    repo.setFileItem(fileId, id);
  }
  if (o.deleted) repo.setItemDeleted(id, NOW);
  if (o.watched !== undefined) db.run("INSERT INTO playback(item_id, watched) VALUES (?, ?)", [id, o.watched ? 1 : 0]);
  return id;
}

const ids = (db: Database, showId: number) => missingEpisodes(db, showId, TODAY).map((m) => `S${m.season}E${m.episode}`);

test("gaps and episodes after the newest file are missing", () => {
  const { db, repo, showId } = setup();
  for (const e of [1, 2, 4]) episode(db, repo, showId, 2, e);
  expect(ids(db, showId)).toEqual(["S2E3", "S2E5", "S2E6", "S2E7", "S2E8"]);
  const first = missingEpisodes(db, showId, TODAY)[0]!;
  expect(first).toEqual({ season: 2, episode: 3, title: "Episode 3", airDate: "2026-11-08" });
});

test("an unaired or undated episode is not missing", () => {
  const { db, repo, showId } = setup();
  episode(db, repo, showId, 2, 1);
  const list = ids(db, showId);
  expect(list).not.toContain("S2E9");
  expect(list).not.toContain("S2E10");
  expect(list).toHaveLength(7);
});

test("watched and deleted is not missing", () => {
  const { db, repo, showId } = setup();
  for (const e of [1, 2, 4, 5, 6, 7, 8]) episode(db, repo, showId, 2, e);
  episode(db, repo, showId, 2, 3, { deleted: true, watched: true });
  expect(ids(db, showId)).toEqual([]);
});

test("deleted without being watched is missing again", () => {
  const { db, repo, showId } = setup();
  for (const e of [1, 2, 4, 5, 6, 7, 8]) episode(db, repo, showId, 2, e);
  episode(db, repo, showId, 2, 3, { deleted: true, watched: false });
  expect(ids(db, showId)).toEqual(["S2E3"]);
});

test("marked watched without a file is not missing", () => {
  const { db, repo, showId } = setup();
  for (const e of [1, 2, 3, 4, 6, 7, 8]) episode(db, repo, showId, 2, e);
  episode(db, repo, showId, 2, 5, { file: false, watched: true });
  expect(ids(db, showId)).toEqual([]);
});

test("nothing before the starting point", () => {
  const { db, repo, showId } = setup();
  repo.upsertSeason(showId, 1, { episode_count: 3 });
  repo.upsertSeason(showId, 2, { episode_count: 10 });
  repo.upsertSeason(showId, 3, { episode_count: 3 });
  repo.replaceTmdbEpisodes(showId, 1, [1, 2, 3].map((e) => ({ episode: e, title: null, air_date: "2020-01-01" })));
  repo.replaceTmdbEpisodes(showId, 3, [1, 2, 3].map((e) => ({ episode: e, title: null, air_date: "2026-01-01" })));
  episode(db, repo, showId, 3, 1);
  episode(db, repo, showId, 3, 3);
  expect(ids(db, showId)).toEqual(["S3E2"]);
});

test("the starting point counts deleted episodes", () => {
  const { db, repo, showId } = setup();
  episode(db, repo, showId, 2, 1, { deleted: true, watched: true });
  episode(db, repo, showId, 2, 4);
  expect(startingPoint(db, showId)).toEqual({ season: 2, episode: 1 });
  expect(ids(db, showId)).toEqual(["S2E2", "S2E3", "S2E5", "S2E6", "S2E7", "S2E8"]);
});

test("the starting point is null without episode items or with specials only", () => {
  const { db, repo, showId } = setup();
  expect(startingPoint(db, showId)).toBeNull();
  episode(db, repo, showId, 0, 1);
  expect(startingPoint(db, showId)).toBeNull();
  expect(ids(db, showId)).toEqual([]);
});

test("a file covering two episodes covers both", () => {
  const { db, repo, showId } = setup();
  for (const e of [1, 2, 3, 4, 7, 8]) episode(db, repo, showId, 2, e);
  episode(db, repo, showId, 2, 5, { end: 6 });
  expect(ids(db, showId)).toEqual([]);
});

test("a season with no files after the starting season is missing whole", () => {
  const { db, repo, showId } = setup();
  repo.upsertSeason(showId, 1, { episode_count: 2 });
  repo.upsertSeason(showId, 2, { episode_count: 10 });
  repo.replaceTmdbEpisodes(showId, 1, [1, 2].map((e) => ({ episode: e, title: null, air_date: "2020-01-01" })));
  episode(db, repo, showId, 1, 1);
  episode(db, repo, showId, 1, 2);
  expect(ids(db, showId)).toEqual(["S2E1", "S2E2", "S2E3", "S2E4", "S2E5", "S2E6", "S2E7", "S2E8"]);
});

test("specials are never missing", () => {
  const { db, repo, showId } = setup();
  repo.replaceTmdbEpisodes(showId, 0, [{ episode: 1, title: "Special", air_date: "2020-01-01" }]);
  episode(db, repo, showId, 2, 1);
  expect(ids(db, showId)).not.toContain("S0E1");
});

test("an ignored and an unmatched show have nothing missing", () => {
  const { db, repo, showId } = setup();
  episode(db, repo, showId, 2, 1);
  expect(ids(db, showId)).toHaveLength(7);
  repo.setShowMissingIgnored(showId, true);
  expect(ids(db, showId)).toEqual([]);
  repo.setShowMissingIgnored(showId, false);
  expect(ids(db, showId)).toHaveLength(7);
  db.run("UPDATE shows SET tmdb_id = NULL WHERE id = ?", [showId]);
  expect(ids(db, showId)).toEqual([]);
});

/** Deletes every file of the show and hides what is left empty, as "Delete from PC" and every scan do. */
function deleteAllFiles(db: Database, repo: Repo): void {
  db.run("UPDATE files SET deleted_at = ? WHERE deleted_at IS NULL", [NOW]);
  repo.hideEmpty(NOW);
}

test("a show whose watched episodes were all deleted still lists what aired since", () => {
  const { db, repo, showId } = setup();
  for (const e of [1, 2, 3, 4, 5]) episode(db, repo, showId, 2, e, { watched: true });
  deleteAllFiles(db, repo);
  expect(repo.getShow(showId)!.deleted_at).toBe(NOW);
  expect(ids(db, showId)).toEqual(["S2E6", "S2E7", "S2E8"]);
  repo.setShowMissingIgnored(showId, true);
  expect(ids(db, showId)).toEqual([]);
});

test("a show deleted without anything watched has nothing missing", () => {
  const { db, repo, showId } = setup();
  for (const e of [1, 2, 3]) episode(db, repo, showId, 2, e, { watched: false });
  deleteAllFiles(db, repo);
  expect(repo.getShow(showId)!.deleted_at).toBe(NOW);
  expect(ids(db, showId)).toEqual([]);
});

test("a merged duplicate of a show has nothing missing; the show it was merged into keeps its list", () => {
  const { db, repo, showId } = setup();
  episode(db, repo, showId, 2, 1, { watched: true });
  const alias = repo.insertShow({ category: "tv", parsed_key: "tv:x 2024", parsed_title: "X", title: "X" }, NOW);
  repo.updateShowMeta(alias, { tmdb_id: 42 });
  repo.replaceTmdbEpisodes(alias, 2, SEASON_2);
  episode(db, repo, alias, 2, 2, { watched: true });
  repo.mergeShowInto(alias, showId, NOW);
  // the alias keeps a watched item of its own when the show already had that episode
  episode(db, repo, alias, 2, 1, { file: false, deleted: true, watched: true });
  deleteAllFiles(db, repo);
  expect(repo.getShow(alias)!.deleted_at).not.toBeNull();
  expect(ids(db, alias)).toEqual([]);
  expect(ids(db, showId)).toEqual(["S2E3", "S2E4", "S2E5", "S2E6", "S2E7", "S2E8"]);
});

test("a file TMDB's list does not have switches the show off", () => {
  const { db, repo, showId } = setup();
  episode(db, repo, showId, 2, 1);
  episode(db, repo, showId, 2, 30);
  expect(ids(db, showId)).toEqual([]);
});

test("a file in a season TMDB does not have switches the show off", () => {
  const { db, repo, showId } = setup();
  repo.upsertSeason(showId, 1, { episode_count: 100 });
  repo.replaceTmdbEpisodes(showId, 1, Array.from({ length: 100 }, (_, i) => ({ episode: i + 1, title: null, air_date: "2020-01-01" })));
  episode(db, repo, showId, 1, 1);
  episode(db, repo, showId, 2, 5);
  // TMDB has no season 2 here: no seasons row and nothing stored for it
  db.run("DELETE FROM tmdb_episodes WHERE show_id = ? AND season = 2", [showId]);
  expect(ids(db, showId)).toEqual([]);
});

test("a season not fetched yet switches nothing off", () => {
  const { db, repo, showId } = setup();
  db.run("DELETE FROM tmdb_episodes WHERE show_id = ? AND season = 2", [showId]);
  repo.upsertSeason(showId, 1, { episode_count: 4 });
  repo.upsertSeason(showId, 2, { episode_count: 10 });
  repo.replaceTmdbEpisodes(showId, 1, [1, 2, 3, 4].map((e) => ({ episode: e, title: null, air_date: "2020-01-01" })));
  episode(db, repo, showId, 1, 1);
  episode(db, repo, showId, 1, 4);
  episode(db, repo, showId, 2, 1);
  expect(ids(db, showId)).toEqual(["S1E2", "S1E3"]);
});

test("replaceTmdbEpisodes replaces one season, listTmdbEpisodes lists, clearTmdbEpisodes empties", () => {
  const { repo, showId } = setup();
  repo.replaceTmdbEpisodes(showId, 1, [{ episode: 1, title: "A", air_date: "2020-01-01" }]);
  repo.replaceTmdbEpisodes(showId, 2, [{ episode: 1, title: "B", air_date: null }]);
  expect(repo.listTmdbEpisodes(showId)).toEqual([
    { season: 1, episode: 1, title: "A", air_date: "2020-01-01" },
    { season: 2, episode: 1, title: "B", air_date: null },
  ]);
  repo.clearTmdbEpisodes(showId);
  expect(repo.listTmdbEpisodes(showId)).toEqual([]);
});

test("the show flags are stored", () => {
  const { repo, showId } = setup();
  expect(repo.getShow(showId)).toMatchObject({ tmdb_status: null, missing_ignored: 0, missing_checked_at: null });
  repo.updateShowMeta(showId, { tmdb_status: "Ended" });
  repo.setShowMissingChecked(showId, 123);
  expect(repo.getShow(showId)).toMatchObject({ tmdb_status: "Ended", missing_checked_at: 123 });
});

test("episodeRanges", () => {
  expect(episodeRanges([{ season: 2, episode: 5 }, { season: 2, episode: 6 }, { season: 2, episode: 7 }, { season: 2, episode: 8 }, { season: 3, episode: 1 }, { season: 3, episode: 4 }, { season: 3, episode: 5 }]))
    .toEqual(["S02E05–E08", "S03E01", "S03E04–E05"]);
  expect(episodeRanges([{ season: 12, episode: 101 }])).toEqual(["S12E101"]);
});

test("localDate is the local calendar date", () => {
  const d = new Date(2026, 11, 3, 23, 59);
  expect(localDate(d.getTime())).toBe("2026-12-03");
});
