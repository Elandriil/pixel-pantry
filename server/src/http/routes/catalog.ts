import type { Database } from "bun:sqlite";
import { Hono } from "hono";
import { basename } from "node:path";
import { libraryFilePath } from "../../config";
import { episodeRanges, localDate, missingEpisodes } from "../../library/missing";
import type { Track } from "../../library/probe";
import type { CollectionRow, FileRow, ItemRow, ShowRow } from "../../library/repo";
import { imageUrl } from "../../metadata/images";
import { audioChoiceFor } from "../../playback/audio";
import { continueWatching, getPlayback } from "../../playback/progress";
import { parsePick, subtitleChoiceFor } from "../../playback/subtitle";
import { listSidecars, type SidecarTrack } from "../../subtitles/sidecar";
import type {
  Card, Category, CategoryPage, CollectionDetail, CollectionSummary, GenreCount, InfoResponse, ItemDetail, ItemSummary, Row, SearchResponse, SeasonDetail, ShowDetail,
  ShowSummary, SubtitleTrack,
} from "../../types";
import type { Deps } from "../deps";
import { HttpError } from "../errors";

const CATEGORIES: readonly Category[] = ["tv", "anime", "movies"];
const RECENT_LIMIT = 30;
const CONTINUE_LIMIT = 30;

export const parseJson = <T>(s: string | null, fallback: T): T => {
  if (!s) return fallback;
  try {
    return (JSON.parse(s) as T) ?? fallback;
  } catch {
    return fallback;
  }
};

const byTitle = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "base" });

/** Regular seasons in order, then specials (season 0), then by episode number. */
function episodeOrder(a: ItemRow, b: ItemRow): number {
  const sa = a.season_number ?? 0;
  const sb = b.season_number ?? 0;
  return (sa === 0 ? 1 : 0) - (sb === 0 ? 1 : 0) || sa - sb || (a.episode_number ?? 0) - (b.episode_number ?? 0);
}

/** Live files of an item, newest first (added_at, then id). */
/** Absolute path of a file, or 404 once its library folder was removed from the settings. */
export function filePath(deps: Deps, file: FileRow): string {
  const abs = libraryFilePath(deps.config().libraries, file.rel_path);
  if (!abs) throw new HttpError(404, "The file's library folder was removed");
  return abs;
}

export function liveFiles(files: FileRow[]): FileRow[] {
  return files
    .filter((f) => f.deleted_at === null)
    .sort((a, b) => (b.added_at ?? 0) - (a.added_at ?? 0) || b.id - a.id);
}

export function toItemSummary(deps: Deps, row: ItemRow, show?: ShowRow | null): ItemSummary {
  const s = show !== undefined ? show : row.show_id !== null ? deps.repo.getShow(row.show_id) : null;
  const p = getPlayback(deps.db, row.id);
  const newest = liveFiles(deps.repo.filesForItem(row.id))[0];
  return {
    id: row.id,
    type: row.type,
    category: row.category as Category,
    title: row.title,
    showId: row.show_id,
    showTitle: s?.title ?? null,
    season: row.season_number,
    episode: row.episode_number,
    episodeEnd: row.episode_end,
    year: row.year,
    runtime: row.runtime,
    overview: row.overview,
    poster: imageUrl("w500", s ? s.poster_path : row.poster_path),
    backdrop: imageUrl("w1280", row.backdrop_path ?? s?.backdrop_path ?? null),
    still: imageUrl("w500", row.still_path),
    airDate: row.air_date,
    progress: p ? { position: p.position, duration: p.duration ?? 0, watched: p.watched === 1 } : null,
    addedAt: newest?.added_at ?? row.created_at ?? 0,
  };
}

/** `addedAt` is the newest live file of the show, so a show with new episodes sorts as recent. */
export function toShowSummary(db: Database, row: ShowRow): ShowSummary {
  const stats = db
    .query(
      `SELECT COUNT(*) AS episodeCount,
              COALESCE(SUM(CASE WHEN COALESCE(p.watched, 0) = 0 THEN 1 ELSE 0 END), 0) AS unwatchedCount,
              (SELECT MAX(f.added_at) FROM files f JOIN items fi ON fi.id = f.item_id
               WHERE fi.show_id = ?1 AND fi.deleted_at IS NULL AND f.deleted_at IS NULL) AS addedAt
       FROM items i LEFT JOIN playback p ON p.item_id = i.id
       WHERE i.show_id = ?1 AND i.type = 'episode' AND i.deleted_at IS NULL`,
    )
    .get(row.id) as { episodeCount: number; unwatchedCount: number; addedAt: number | null };
  return {
    id: row.id,
    category: row.category as Category,
    title: row.title,
    year: row.year,
    overview: row.overview,
    poster: imageUrl("w500", row.poster_path),
    backdrop: imageUrl("w1280", row.backdrop_path),
    rating: row.rating,
    genres: parseJson<string[]>(row.genres, []),
    episodeCount: stats.episodeCount,
    unwatchedCount: stats.unwatchedCount,
    matched: row.tmdb_id !== null,
    addedAt: stats.addedAt ?? row.created_at ?? 0,
  };
}

export function categoryParam(raw: string): Category {
  if (!CATEGORIES.includes(raw as Category)) throw new HttpError(404, "Unknown category");
  return raw as Category;
}

export function parseId(raw: string): number {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) throw new HttpError(400, "Invalid id");
  return id;
}

/** A show that exists and is not hidden, or 404. */
export function liveShow(deps: Deps, id: number): ShowRow {
  const show = deps.repo.getShow(id);
  if (!show || show.deleted_at !== null) throw new HttpError(404, "Show not found");
  return show;
}

/** An item that exists and is not hidden, or 404. */
export function liveItem(deps: Deps, id: number): ItemRow {
  const item = deps.repo.getItem(id);
  if (!item || item.deleted_at !== null) throw new HttpError(404, "Item not found");
  return item;
}

function continueRow(deps: Deps, category: Category | null): Row {
  const cards: Card[] = [];
  for (const e of continueWatching(deps.db, category, CONTINUE_LIMIT)) {
    const item = deps.repo.getItem(e.itemId);
    if (item) cards.push({ kind: "item", item: toItemSummary(deps, item), reason: e.reason });
  }
  return { key: "continue", title: "Continue watching", cards };
}

/** Show cards for the category's shows plus item cards for its movies. */
function libraryCards(deps: Deps, categories: readonly Category[]): { card: Card; title: string; addedAt: number; genres: string[] }[] {
  const out: { card: Card; title: string; addedAt: number; genres: string[] }[] = [];
  for (const category of categories) {
    for (const row of deps.repo.listShows(category)) {
      const show = toShowSummary(deps.db, row);
      out.push({ card: { kind: "show", show }, title: show.title, addedAt: show.addedAt, genres: show.genres });
    }
    for (const row of deps.repo.listMovies(category)) {
      const item = toItemSummary(deps, row, null);
      out.push({ card: { kind: "item", item }, title: item.title, addedAt: item.addedAt, genres: parseJson<string[]>(row.genres, []) });
    }
  }
  return out;
}

/** Oldest release first; films without a date last, by year, then title. */
function releaseOrder(a: ItemRow, b: ItemRow): number {
  if ((a.release_date === null) !== (b.release_date === null)) return a.release_date === null ? 1 : -1;
  if (a.release_date !== null && b.release_date !== null && a.release_date !== b.release_date) return a.release_date < b.release_date ? -1 : 1;
  return (a.year ?? 9999) - (b.year ?? 9999) || byTitle(a.title, b.title);
}

/** The collection's films in this category, oldest first, or 404 with fewer than two. */
export function collectionFilms(deps: Deps, category: Category, id: number): { row: CollectionRow; films: ItemRow[] } {
  const row = deps.repo.getCollection(id);
  const films = deps.repo.listCollectionMovies(category, id).sort(releaseOrder);
  if (!row || films.length < 2) throw new HttpError(404, "Collection not found");
  return { row, films };
}

function toCollectionSummary(deps: Deps, category: Category, row: CollectionRow, films: ItemRow[]): CollectionSummary {
  const items = films.map((f) => toItemSummary(deps, f, null));
  return {
    id: row.id,
    category,
    title: row.name,
    poster: imageUrl("w500", row.poster_path) ?? items[0]?.poster ?? null,
    backdrop: imageUrl("w1280", row.backdrop_path),
    filmCount: items.length,
    unwatchedCount: items.filter((i) => !i.progress?.watched).length,
    addedAt: Math.max(...items.map((i) => i.addedAt)),
  };
}

/** Collection cards for the films of each collection with two or more films, the other films staying as they are. */
function withCollections(deps: Deps, category: Category, entries: ReturnType<typeof libraryCards>): ReturnType<typeof libraryCards> {
  const groups = new Map<number, ItemRow[]>();
  for (const row of deps.repo.listMovies(category)) {
    if (row.collection_id === null || row.tmdb_id === null) continue;
    groups.set(row.collection_id, [...(groups.get(row.collection_id) ?? []), row]);
  }
  const grouped = new Set<number>();
  const out: ReturnType<typeof libraryCards> = [];
  for (const [id, films] of groups) {
    const row = deps.repo.getCollection(id);
    if (!row || films.length < 2) continue;
    films.forEach((f) => grouped.add(f.id));
    const collection = toCollectionSummary(deps, category, row, films);
    const genres = [...new Set(films.flatMap((f) => parseJson<string[]>(f.genres, [])))];
    out.push({ card: { kind: "collection", collection }, title: collection.title, addedAt: collection.addedAt, genres });
  }
  return [...entries.filter((e) => e.card.kind !== "item" || !grouped.has(e.card.item.id)), ...out];
}

function recentRow(entries: ReturnType<typeof libraryCards>): Row {
  const cards = [...entries]
    .sort((a, b) => b.addedAt - a.addedAt || byTitle(a.title, b.title))
    .slice(0, RECENT_LIMIT)
    .map((e) => e.card);
  return { key: "recent", title: "Recently added", cards };
}

function allRow(entries: ReturnType<typeof libraryCards>, title = "All"): Row {
  const cards = [...entries].sort((a, b) => byTitle(a.title, b.title)).map((e) => e.card);
  return { key: "all", title, cards };
}

/** Every genre of the entries with its number of titles, most titles first, then by name. */
function genreCounts(entries: ReturnType<typeof libraryCards>): GenreCount[] {
  const counts = new Map<string, number>();
  for (const e of entries) for (const g of new Set(e.genres)) counts.set(g, (counts.get(g) ?? 0) + 1);
  return [...counts].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || byTitle(a.name, b.name));
}

/** A film nobody has started: no playback row, or not watched and at position 0. */
function unstarted(deps: Deps, itemId: number): boolean {
  const p = getPlayback(deps.db, itemId);
  return !p || (p.watched === 0 && p.position === 0);
}

function showDetail(deps: Deps, show: ShowRow): ShowDetail {
  const episodes = deps.repo.listEpisodes(show.id).sort(episodeOrder);
  const seasonRows = new Map(deps.repo.listSeasons(show.id).map((s) => [s.number, s]));
  const bySeason = new Map<number, ItemSummary[]>();
  for (const ep of episodes) {
    const n = ep.season_number ?? 0;
    if (!bySeason.has(n)) bySeason.set(n, []);
    bySeason.get(n)!.push(toItemSummary(deps, ep, show));
  }
  // Only seasons with at least one live episode; TMDB season rows for seasons we have no files for are skipped.
  const seasons: SeasonDetail[] = [...bySeason.entries()].map(([number, eps]) => {
    const row = seasonRows.get(number);
    return {
      number,
      name: number === 0 ? "Specials" : row?.name ?? `Season ${number}`,
      poster: imageUrl("w500", row?.poster_path ?? null),
      episodes: eps,
    };
  });

  const entry = continueWatching(deps.db, show.category as Category, Number.MAX_SAFE_INTEGER).find(
    (e) => deps.repo.getItem(e.itemId)?.show_id === show.id,
  );
  const all = seasons.flatMap((s) => s.episodes);
  const resume =
    (entry && all.find((e) => e.id === entry.itemId)) || all.find((e) => !e.progress?.watched) || null;
  const { fileCount } = deps.db
    .query(
      `SELECT COUNT(*) AS fileCount FROM files f JOIN items i ON i.id = f.item_id
       WHERE i.show_id = ? AND f.deleted_at IS NULL AND i.deleted_at IS NULL`,
    )
    .get(show.id) as { fileCount: number };
  const out: ShowDetail = { show: toShowSummary(deps.db, show), seasons, resume, fileCount };
  const missing = missingEpisodes(deps.db, show.id, localDate(deps.now()));
  if (missing.length > 0) out.missing = { count: missing.length, ranges: episodeRanges(missing) };
  return out;
}

/** Subtitle tracks embedded in a probed file, in stream order. */
export function embeddedTracks(file: FileRow): SubtitleTrack[] {
  return parseJson<Track[]>(file.subtitle_tracks, []).map((t) => ({
    id: `embedded:${t.index}`,
    label: t.title ?? t.language ?? `Track ${t.index}`,
    lang: t.language,
    url: null,
    format: "embedded",
  }));
}

/** A sidecar as a track: its id and URL carry the file's basename, so they stay valid when other sidecars appear. */
export function sidecarTrack(itemId: number, t: SidecarTrack): SubtitleTrack {
  const name = encodeURIComponent(basename(t.path));
  return { id: `sidecar:${name}`, label: t.label, lang: t.lang, url: `/api/items/${itemId}/subtitles/sidecar/${name}`, format: t.format };
}

/** Sidecars next to a video; none when its folder cannot be read. */
export async function sidecarsOf(videoAbsPath: string): Promise<SidecarTrack[]> {
  try {
    return await listSidecars(videoAbsPath);
  } catch {
    return [];
  }
}

/** Embedded tracks of the file, then the sidecars next to it. */
export async function subtitleTracks(deps: Deps, itemId: number, file: FileRow): Promise<SubtitleTrack[]> {
  const abs = libraryFilePath(deps.config().libraries, file.rel_path);
  const sidecars = abs ? await sidecarsOf(abs) : [];
  return [...embeddedTracks(file), ...sidecars.map((t) => sidecarTrack(itemId, t))];
}

/**
 * The audio tracks of `file` and the audio choice to report for `item`: its stored one, or for an episode of a
 * show with an audio language the track of that language (`playback/audio.ts`).
 */
export function audioOf(deps: Deps, item: ItemRow, file: FileRow | undefined): { tracks: Track[]; choice: string | null } {
  const tracks = parseJson<Track[]>(file?.audio_tracks ?? null, []);
  const stored = getPlayback(deps.db, item.id)?.audio_choice ?? null;
  const language = item.show_id !== null ? (deps.repo.getShow(item.show_id)?.audio_language ?? null) : null;
  return { tracks, choice: audioChoiceFor(tracks, stored, language) };
}

async function itemDetail(deps: Deps, item: ItemRow): Promise<ItemDetail> {
  const show = item.show_id !== null ? liveShow(deps, item.show_id) : null;
  const file = liveFiles(deps.repo.filesForItem(item.id))[0];
  if (!file) throw new HttpError(404, "Item has no file");

  let next: ItemSummary | null = null;
  let prev: ItemSummary | null = null;
  if (show) {
    const eps = deps.repo.listEpisodes(show.id).sort(episodeOrder);
    const i = eps.findIndex((e) => e.id === item.id);
    if (i > 0) prev = toItemSummary(deps, eps[i - 1]!, show);
    if (i >= 0 && i < eps.length - 1) next = toItemSummary(deps, eps[i + 1]!, show);
  }

  const subtitles = await subtitleTracks(deps, item.id, file);
  const p = getPlayback(deps.db, item.id);
  const audio = audioOf(deps, item, file);
  return {
    item: toItemSummary(deps, item, show),
    streamUrl: `/api/items/${item.id}/stream`,
    fileName: basename(file.rel_path),
    fileSize: file.size ?? 0,
    audio: audio.tracks,
    subtitles,
    next,
    prev,
    // Its stored one, or for an episode of a show with a subtitle pick the matching track (`playback/subtitle.ts`).
    subtitleChoice: subtitleChoiceFor(subtitles, p?.subtitle_choice ?? null, show ? parsePick(show.subtitle_pick) : null),
    audioChoice: audio.choice,
  };
}

export function catalogRoutes(deps: Deps): Hono {
  const r = new Hono();

  r.get("/home", (c) => {
    const page: CategoryPage = {
      category: "home",
      rows: [continueRow(deps, null), recentRow(libraryCards(deps, CATEGORIES))],
    };
    return c.json(page);
  });

  r.get("/categories/:category", (c) => {
    const category = categoryParam(c.req.param("category"));
    const entries = libraryCards(deps, [category]);
    const genre = c.req.query("genre");
    // Collection cards only for an app that asks; Recently added keeps the single films, the genres count them one by one.
    const listed = c.req.query("collections") === "1" && category === "movies" ? withCollections(deps, category, entries) : entries;
    const shown = genre === undefined ? listed : listed.filter((e) => e.genres.includes(genre));
    const rows =
      genre === undefined ? [continueRow(deps, category), recentRow(entries), allRow(listed)] : [allRow(shown, genre)];
    const page: CategoryPage = { category, rows, genres: genreCounts(entries) };
    if (category === "movies" && shown.some((e) => e.card.kind !== "show")) page.random = true;
    return c.json(page);
  });

  r.get("/categories/:category/collections/:id", (c) => {
    const category = categoryParam(c.req.param("category"));
    const { row, films } = collectionFilms(deps, category, parseId(c.req.param("id")));
    const items = films.map((f) => toItemSummary(deps, f, null));
    const detail: CollectionDetail = {
      collection: toCollectionSummary(deps, category, row, films),
      films: items,
      resume: items.find((i) => !i.progress?.watched) ?? items[0]!,
    };
    return c.json(detail);
  });

  /** A random live film of the movies category, preferring unstarted ones and avoiding `not`. */
  r.get("/movies/random", (c) => {
    const genre = c.req.query("genre");
    const not = c.req.query("not");
    let pool = deps.repo.listMovies("movies");
    if (genre !== undefined) pool = pool.filter((m) => parseJson<string[]>(m.genres, []).includes(genre));
    if (pool.length === 0) throw new HttpError(404, "No movies");
    if (not !== undefined && pool.some((m) => String(m.id) !== not)) pool = pool.filter((m) => String(m.id) !== not);
    const fresh = pool.filter((m) => unstarted(deps, m.id));
    if (fresh.length > 0) pool = fresh;
    const pick = pool[Math.min(pool.length - 1, Math.floor((deps.random ?? Math.random)() * pool.length))]!;
    return c.json(toItemSummary(deps, pick, null));
  });

  r.get("/shows/:id", (c) => c.json(showDetail(deps, liveShow(deps, parseId(c.req.param("id"))))));

  r.get("/items/:id", async (c) => c.json(await itemDetail(deps, liveItem(deps, parseId(c.req.param("id"))))));

  r.get("/search", (c) => {
    const q = (c.req.query("q") ?? "").trim();
    if (!q) return c.json({ shows: [], movies: [] } satisfies SearchResponse);
    const found = deps.repo.searchTitles(q);
    return c.json({
      shows: found.shows.map((s) => toShowSummary(deps.db, s)),
      movies: found.movies.map((m) => toItemSummary(deps, m, null)),
    } satisfies SearchResponse);
  });

  /** Lets a client check that an address really is a Pixel Pantry server. */
  r.get("/info", (c) => c.json({ name: "Pixel Pantry", version: "1", serverId: deps.config().auth.serverId } satisfies InfoResponse));

  return r;
}
