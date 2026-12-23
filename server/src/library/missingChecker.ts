import type { Database } from "bun:sqlite";
import type { Logger } from "../log";
import type { TmdbClient } from "../metadata/tmdb";
import { countsForMissing, localDate, missingShows, startingPoint } from "./missing";
import type { Repo, ShowRow } from "./repo";
import { applyTvDetails } from "./scanner";

/** An airing show's episode list is asked for again after this long. */
export const AIRING_RECHECK_MS = 20 * 60 * 60 * 1000;
/** A show TMDB lists as Ended or Canceled is asked for again after this long. */
export const ENDED_RECHECK_MS = 7 * 24 * 60 * 60 * 1000;
/** How often the server looks for shows that are due. */
export const MISSING_TICK_MS = 60 * 60 * 1000;

export interface MissingStatus {
  state: "idle" | "checking";
  /** When the last run that reached its end finished; null until the first one (kept in memory only). */
  checkedAt: number | null;
  lastError: string | null;
}

export interface MissingCheckerDeps {
  db: Database;
  repo: Repo;
  tmdb: Pick<TmdbClient, "tvDetails" | "tvSeason">;
  log: Logger;
  now?: () => number;
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const isNotFound = (err: unknown): boolean => message(err).startsWith("TMDB 404");

/**
 * Keeps TMDB's episode lists of the matched shows in the database, which is what the "Missing episodes" list reads.
 * Only this and the scanner ask TMDB; no page does.
 */
export class MissingChecker {
  private st: MissingStatus = { state: "idle", checkedAt: null, lastError: null };
  private inFlight: Promise<MissingStatus> | null = null;
  private readonly now: () => number;

  constructor(private readonly deps: MissingCheckerDeps) {
    this.now = deps.now ?? Date.now;
  }

  status(): MissingStatus {
    return { ...this.st };
  }

  /** Runs one check; a call made while one runs gets that run's promise. `force` treats every show as due. */
  check(opts: { force?: boolean } = {}): Promise<MissingStatus> {
    if (!this.inFlight) {
      this.st.state = "checking";
      this.inFlight = this.run(opts.force === true).finally(() => {
        this.inFlight = null;
      });
    }
    return this.inFlight;
  }

  private async run(force: boolean): Promise<MissingStatus> {
    const { log } = this.deps;
    try {
      for (const { id } of missingShows(this.deps.db)) {
        // read again at its turn: an earlier show's check may have taken a while
        const show = this.current(id, null);
        if (show && startingPoint(this.deps.db, id)) await this.checkShow(show, force);
      }
      this.st.checkedAt = this.now();
      this.st.lastError = null;
    } catch (err) {
      this.st.lastError = message(err);
      log.warn("episode list check stopped", { error: this.st.lastError });
    }
    this.st.state = "idle";
    return this.status();
  }

  private isDue(show: ShowRow, force: boolean): boolean {
    if (force || show.missing_checked_at === null) return true;
    const ended = show.tmdb_status === "Ended" || show.tmdb_status === "Canceled";
    return this.now() - show.missing_checked_at >= (ended ? ENDED_RECHECK_MS : AIRING_RECHECK_MS);
  }

  /**
   * The show as it is now, if the check may still write for it: it counts, is not ignored, and (with `tmdbId`) is still
   * matched to the TMDB id the request was made with. The owner can re-match or ignore it while TMDB answers.
   */
  private current(showId: number, tmdbId: number | null): ShowRow | null {
    const show = this.deps.repo.getShow(showId);
    if (!show || show.missing_ignored || show.tmdb_id === null) return null;
    if (tmdbId !== null && show.tmdb_id !== tmdbId) return null;
    return countsForMissing(this.deps.db, showId) ? show : null;
  }

  /**
   * A 404 is TMDB knowing nothing of the show or season: logged, and the show counts as checked. Anything else throws.
   * After every answer the show is read again; when it no longer may be written for, the rest of it is skipped.
   */
  private async checkShow(show: ShowRow, force: boolean): Promise<void> {
    const { repo, tmdb, log } = this.deps;
    const tmdbId = show.tmdb_id!;
    const due = this.isDue(show, force);
    const stillOurs = () => this.current(show.id, tmdbId) !== null;
    try {
      if (due) {
        const details = await tmdb.tvDetails(tmdbId);
        if (!stillOurs()) return;
        applyTvDetails(repo, show.id, details);
      }
      const start = startingPoint(this.deps.db, show.id)!;
      const today = localDate(this.now());
      const seasons = repo.listSeasons(show.id).filter((s) => s.number >= Math.max(1, start.season) && (s.episode_count ?? 0) > 0);
      const stored = repo.listTmdbEpisodes(show.id);
      const newest = Math.max(...seasons.map((s) => s.number));
      for (const s of seasons) {
        const rows = stored.filter((e) => e.season === s.number);
        const open = rows.some((e) => !e.air_date || e.air_date > today);
        if (rows.length > 0 && !(due && (s.number === newest || open))) continue;
        const list = await tmdb.tvSeason(tmdbId, s.number);
        if (!stillOurs()) return;
        repo.replaceTmdbEpisodes(
          show.id, s.number, list.episodes.map((e) => ({ episode: e.episode_number, title: e.name || null, air_date: e.air_date || null })),
        );
      }
      if (due && stillOurs()) repo.setShowMissingChecked(show.id, this.now());
    } catch (err) {
      if (!isNotFound(err)) throw err;
      log.warn("tmdb episode list not found", { key: show.parsed_key, error: message(err) });
      if (due && stillOurs()) repo.setShowMissingChecked(show.id, this.now());
    }
  }
}
