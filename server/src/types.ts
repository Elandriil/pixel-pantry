import type { Track } from "./library/probe";
import type { ScanStatus } from "./library/scanner";
import type { HistoryEntry, Stats } from "./playback/history";
import type { OsResult } from "./subtitles/opensubtitles";

export type { HistoryEntry, OsResult, ScanStatus, Stats };

export type Category = 'tv' | 'anime' | 'movies';

export type FetchFn = typeof fetch;

export interface Progress { position: number; duration: number; watched: boolean }
export interface ItemSummary { id: number; type: 'episode' | 'movie'; category: Category; title: string; showId: number | null; showTitle: string | null; season: number | null; episode: number | null; episodeEnd: number | null; year: number | null; runtime: number | null; overview: string | null; poster: string | null; backdrop: string | null; still: string | null; airDate: string | null; progress: Progress | null; addedAt: number }
export interface ShowSummary { id: number; category: Category; title: string; year: number | null; overview: string | null; poster: string | null; backdrop: string | null; rating: number | null; genres: string[]; episodeCount: number; unwatchedCount: number; matched: boolean; addedAt: number }
export interface CollectionSummary { id: number; category: Category; title: string; poster: string | null; backdrop: string | null; filmCount: number; unwatchedCount: number; addedAt: number }
export type Card = { kind: 'show'; show: ShowSummary; nextUp?: ItemSummary } | { kind: 'item'; item: ItemSummary; reason?: 'resume' | 'next' } | { kind: 'collection'; collection: CollectionSummary }
export interface CollectionDetail { collection: CollectionSummary; films: ItemSummary[]; resume: ItemSummary }
export interface Row { key: 'continue' | 'recent' | 'all'; title: string; cards: Card[] }
export interface GenreCount { name: string; count: number }
/** `genres` and `random` only come with a category page; `random` says the answer has a film to pick. */
export interface CategoryPage { category: Category | 'home'; rows: Row[]; genres?: GenreCount[]; random?: boolean }
export interface SeasonDetail { number: number; name: string; poster: string | null; episodes: ItemSummary[] }
/** Episodes that have aired and are not on the disk: how many, and as ranges (`S02E05–E08`). */
export interface MissingSummary { count: number; ranges: string[] }
export interface ShowDetail { show: ShowSummary; seasons: SeasonDetail[]; resume: ItemSummary | null; fileCount: number /* live files, for the delete confirmation */; missing?: MissingSummary /* only when count > 0 */ }
/** `GET /admin/api/missing`: the "Missing episodes" view. */
export interface MissingReport {
  state: 'idle' | 'checking';
  checkedAt: number | null;
  error: string | null;
  shows: { id: number; title: string; category: Category; count: number; ranges: string[]; newestAirDate: string }[];
  ignored: { id: number; title: string }[];
}
export interface ItemDetail { item: ItemSummary; streamUrl: string; fileName: string; fileSize: number; audio: Track[]; subtitles: SubtitleTrack[]; next: ItemSummary | null; prev: ItemSummary | null; subtitleChoice: string | null; audioChoice: string | null }
export interface SubtitleTrack { id: string /* "embedded:3" | "sidecar:<encodeURIComponent(basename)>" */; label: string; lang: string | null; url: string | null /* null for embedded */; format: 'srt' | 'vtt' | 'ass' | 'embedded' }
// response envelopes
export interface SearchResponse { shows: ShowSummary[]; movies: ItemSummary[] }
export interface HistoryResponse { entries: (HistoryEntry & { item: ItemSummary })[] }
export interface ProgressResponse { sessionId: number; watched: boolean }
export interface DeleteResponse { trashed: string[] }
export interface SubtitleListResponse { tracks: SubtitleTrack[] }
export interface SubtitleSearchResponse { results: OsResult[] }
/** `GET /api/app`: the TV app this server carries. */
export interface AppInfo { versionCode: number; versionName: string; size: number; sha256: string; url: string }
export interface InfoResponse { name: 'Pixel Pantry'; version: '1'; serverId: string /* the TV checks it before sending its token */ }
export interface Settings { skipBackSeconds: number; skipForwardSeconds: number; autoplayNext: boolean }

/** A value fixed at construction or read fresh on every use (e.g. a getter over the live config). */
export type Lazy<T> = T | (() => T);
export const resolve = <T>(v: Lazy<T>): T => (typeof v === "function" ? (v as () => T)() : v);
