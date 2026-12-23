import { DEFAULT_TIMEOUT_MS, withTimeout } from "../net";
import { resolve, type FetchFn, type Lazy } from "../types";

const BASE = "https://api.themoviedb.org";
const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * TV details and seasons change while a show airs. The scanner retries missing episodes daily and refreshes
 * shows weekly, so these are cached for less than a day or the retry would only see the cached answer.
 */
const TV_MAX_AGE_MS = 12 * 60 * 60 * 1000;

export type TmdbSearchResult = {
  id: number;
  title: string;
  /** The title in the original language (e.g. romaji or kanji for anime), when TMDB has one. */
  originalTitle: string | null;
  year: number | null;
  popularity: number;
  /** TMDB's `poster_path` (e.g. `/abc.jpg`), for showing the candidate on the admin page. */
  posterPath: string | null;
};

export type TmdbTvDetails = {
  id: number;
  name: string;
  first_air_date: string;
  overview: string;
  poster_path: string | null;
  backdrop_path: string | null;
  vote_average: number;
  genres: { name: string }[];
  /** "Returning Series", "Ended", "Canceled", ... */
  status?: string | null;
  seasons: { season_number: number; name: string; episode_count: number; poster_path: string | null }[];
};

export type TmdbSeason = {
  season_number: number;
  name: string;
  poster_path: string | null;
  episodes: {
    id: number;
    episode_number: number;
    name: string;
    overview: string;
    still_path: string | null;
    air_date: string | null;
    runtime: number | null;
  }[];
};

export type TmdbMovieDetails = {
  id: number;
  title: string;
  release_date: string;
  overview: string;
  poster_path: string | null;
  backdrop_path: string | null;
  vote_average: number;
  genres: { name: string }[];
  runtime: number | null;
  belongs_to_collection?: { id: number; name: string; poster_path: string | null; backdrop_path: string | null } | null;
};

/** What TMDB says about a key: accepted, refused (401), or no usable answer (offline, timeout, server error). */
export type KeyCheck = "ok" | "rejected" | "unreachable";

export type TmdbCache = { get(key: string, maxAgeMs: number): string | null; set(key: string, json: string): void };

type RawResult = {
  id: number;
  name?: string;
  title?: string;
  original_name?: string;
  original_title?: string;
  first_air_date?: string;
  release_date?: string;
  popularity?: number;
  poster_path?: string | null;
};

export class TmdbClient {
  private readonly apiKey: Lazy<string>;
  private readonly fetchFn: FetchFn;
  private readonly cache: TmdbCache;
  private readonly maxAgeMs: number;
  private readonly timeoutMs: number;

  constructor(opts: { apiKey: Lazy<string>; fetchFn: FetchFn; cache: TmdbCache; cacheMaxAgeMs?: number; timeoutMs?: number }) {
    this.apiKey = opts.apiKey;
    this.fetchFn = opts.fetchFn;
    this.cache = opts.cache;
    this.maxAgeMs = opts.cacheMaxAgeMs ?? DEFAULT_MAX_AGE_MS;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  searchTv(query: string, year?: number | null): Promise<TmdbSearchResult[]> {
    return this.search("tv", query, "first_air_date_year", year);
  }

  searchMovie(query: string, year?: number | null): Promise<TmdbSearchResult[]> {
    return this.search("movie", query, "year", year);
  }

  tvDetails(id: number): Promise<TmdbTvDetails> {
    return this.get(`/3/tv/${id}`, Math.min(this.maxAgeMs, TV_MAX_AGE_MS));
  }

  tvSeason(id: number, season: number): Promise<TmdbSeason> {
    return this.get(`/3/tv/${id}/season/${season}`, Math.min(this.maxAgeMs, TV_MAX_AGE_MS));
  }

  movieDetails(id: number): Promise<TmdbMovieDetails> {
    return this.get(`/3/movie/${id}`);
  }

  /**
   * Asks TMDB whether it accepts `key`, before the key is saved. Never answered from the cache (a cached search
   * would pass under any key) and never throws.
   */
  async checkKey(key: string): Promise<KeyCheck> {
    try {
      const { res } = await this.request("/3/configuration", key);
      if (res.ok) return "ok";
      return res.status === 401 ? "rejected" : "unreachable";
    } catch {
      return "unreachable";
    }
  }

  private async search(
    kind: "tv" | "movie",
    query: string,
    yearParam: string,
    year?: number | null,
  ): Promise<TmdbSearchResult[]> {
    const params = new URLSearchParams({ query });
    if (year != null) params.set(yearParam, String(year));
    const data = await this.get<{ results?: RawResult[] }>(`/3/search/${kind}?${params}`);
    return (data.results ?? []).map((r) => {
      const date = (kind === "tv" ? r.first_air_date : r.release_date) ?? "";
      const y = date ? Number.parseInt(date.slice(0, 4), 10) : Number.NaN;
      return {
        id: r.id,
        title: (kind === "tv" ? r.name : r.title) ?? "",
        originalTitle: (kind === "tv" ? r.original_name : r.original_title) || null,
        year: Number.isNaN(y) ? null : y,
        popularity: r.popularity ?? 0,
        posterPath: r.poster_path || null,
      };
    });
  }

  private async get<T>(path: string, maxAgeMs = this.maxAgeMs): Promise<T> {
    const apiKey = resolve(this.apiKey);
    if (!apiKey) throw new Error("TMDB API key not set");
    const cached = this.cache.get(path, maxAgeMs);
    if (cached !== null) return JSON.parse(cached) as T;

    const { res, body } = await this.request(path, apiKey);
    if (!res.ok) throw new Error(`TMDB ${res.status}: ${body}`);
    this.cache.set(path, body);
    return JSON.parse(body) as T;
  }

  /** One uncached request with the given key: a v4 token (`eyJ…`) goes in a Bearer header, a v3 key in `api_key`. */
  private request(path: string, apiKey: string): Promise<{ res: Response; body: string }> {
    const bearer = apiKey.startsWith("eyJ");
    const url = bearer
      ? `${BASE}${path}`
      : `${BASE}${path}${path.includes("?") ? "&" : "?"}api_key=${encodeURIComponent(apiKey)}`;
    return withTimeout("TMDB", this.timeoutMs, async (signal) => {
      const res = await this.fetchFn(url, {
        headers: bearer ? { Authorization: `Bearer ${apiKey}`, Accept: "application/json" } : { Accept: "application/json" },
        signal,
      });
      return { res, body: await res.text() };
    });
  }
}
