import type { Database } from "bun:sqlite";
import type { ShowRow } from "./repo";

export interface MissingEpisode {
  season: number;
  episode: number;
  title: string | null;
  airDate: string;
}

/**
 * The shows the missing-episodes list is about (`s` is the show row): matched TV Shows and Anime that are live, or
 * hidden only because they are empty (every file deleted) with at least one episode watched. A show deleted whole with
 * nothing watched was dropped and is left out. A merged duplicate (`Repo.mergeShowInto` hides it and leaves hidden
 * items behind) is left out too: for it, the oldest show of the category with its TMDB id, the one it was merged into
 * (`Repo.getShowByTmdbId`), is another show.
 */
const COUNTS_FOR_MISSING = `s.tmdb_id IS NOT NULL AND s.category IN ('tv', 'anime') AND (
  s.deleted_at IS NULL OR (
    NOT EXISTS (SELECT 1 FROM items i WHERE i.show_id = s.id AND i.deleted_at IS NULL)
    AND EXISTS (SELECT 1 FROM items i JOIN playback p ON p.item_id = i.id AND p.watched = 1
                WHERE i.show_id = s.id AND i.type = 'episode')
    AND s.id = (SELECT c.id FROM shows c WHERE c.tmdb_id = s.tmdb_id AND c.category = s.category ORDER BY c.id LIMIT 1)
  ))`;

/** Every show that counts for missing episodes (ignored ones included), by title. */
export function missingShows(db: Database): ShowRow[] {
  return db.query(`SELECT s.* FROM shows s WHERE ${COUNTS_FOR_MISSING} ORDER BY s.title COLLATE NOCASE`).all() as ShowRow[];
}

/** Whether one show counts for missing episodes (ignored or not). */
export function countsForMissing(db: Database, showId: number): boolean {
  return db.query(`SELECT 1 FROM shows s WHERE s.id = ? AND ${COUNTS_FOR_MISSING}`).get(showId) !== null;
}

/** The first episode the show has had on the disk or in the history: the lowest (season, episode), deleted ones included. */
export function startingPoint(db: Database, showId: number): { season: number; episode: number } | null {
  const row = db
    .query(
      `SELECT season_number AS season, episode_number AS episode FROM items
       WHERE show_id = ? AND type = 'episode' AND season_number >= 1 AND episode_number IS NOT NULL
       ORDER BY season_number, episode_number LIMIT 1`,
    )
    .get(showId) as { season: number; episode: number } | null;
  return row ?? null;
}

/**
 * The episodes TMDB lists as aired (`air_date <= today`, `YYYY-MM-DD`) that are not on the disk and were not watched,
 * from the starting point on. Specials never count. Nothing is listed for a show that does not count
 * (`missingShows`), is ignored, has no episodes, or whose numbering does not agree with TMDB's (a live episode TMDB's
 * list lacks, or a season TMDB lacks); a season TMDB has but whose list is not stored yet does not count against it.
 */
export function missingEpisodes(db: Database, showId: number, today: string): MissingEpisode[] {
  const show = db.query(`SELECT 1 FROM shows s WHERE s.id = ? AND s.missing_ignored = 0 AND ${COUNTS_FOR_MISSING}`).get(showId);
  if (!show) return [];
  const start = startingPoint(db, showId);
  if (!start) return [];

  const untrusted = db
    .query(
      `SELECT 1 FROM items i
       WHERE i.show_id = ?1 AND i.type = 'episode' AND i.deleted_at IS NULL
         AND i.season_number >= 1 AND i.episode_number IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM tmdb_episodes t
                         WHERE t.show_id = ?1 AND t.season = i.season_number AND t.episode = i.episode_number)
         AND (EXISTS (SELECT 1 FROM tmdb_episodes t WHERE t.show_id = ?1 AND t.season = i.season_number)
              OR NOT EXISTS (SELECT 1 FROM seasons s
                             WHERE s.show_id = ?1 AND s.number = i.season_number AND s.episode_count > 0))
       LIMIT 1`,
    )
    .get(showId);
  if (untrusted) return [];

  const rows = db
    .query(
      `SELECT t.season, t.episode, t.title, t.air_date AS airDate FROM tmdb_episodes t
       WHERE t.show_id = ?1 AND t.season >= 1 AND t.air_date IS NOT NULL AND t.air_date <> '' AND t.air_date <= ?2
         AND (t.season > ?3 OR (t.season = ?3 AND t.episode >= ?4))
         AND NOT EXISTS (SELECT 1 FROM items i JOIN files f ON f.item_id = i.id AND f.deleted_at IS NULL
                         WHERE i.show_id = ?1 AND i.type = 'episode' AND i.deleted_at IS NULL
                           AND i.season_number = t.season
                           AND t.episode BETWEEN i.episode_number AND COALESCE(i.episode_end, i.episode_number))
         AND NOT EXISTS (SELECT 1 FROM items i JOIN playback p ON p.item_id = i.id AND p.watched = 1
                         WHERE i.show_id = ?1 AND i.type = 'episode'
                           AND i.season_number = t.season
                           AND t.episode BETWEEN i.episode_number AND COALESCE(i.episode_end, i.episode_number))
       ORDER BY t.season, t.episode`,
    )
    .all(showId, today, start.season, start.episode) as MissingEpisode[];
  return rows;
}

/** `["S02E05–E08", "S03E01"]`: consecutive episodes of a season merge into one range. Expects season, episode order. */
export function episodeRanges(eps: { season: number; episode: number }[]): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < eps.length) {
    const first = eps[i]!;
    let j = i;
    while (j + 1 < eps.length && eps[j + 1]!.season === first.season && eps[j + 1]!.episode === eps[j]!.episode + 1) j++;
    const label = `S${pad(first.season)}E${pad(first.episode)}`;
    out.push(j > i ? `${label}–E${pad(eps[j]!.episode)}` : label);
    i = j + 1;
  }
  return out;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** The server's local date, `YYYY-MM-DD`. */
export function localDate(now: number): string {
  const d = new Date(now);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
