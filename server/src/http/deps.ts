import type { Database } from "bun:sqlite";
import type { Config } from "../config";
import type { MissingChecker } from "../library/missingChecker";
import type { Repo } from "../library/repo";
import type { Scanner } from "../library/scanner";
import type { Logger } from "../log";
import type { ImageStore } from "../metadata/images";
import type { TmdbClient } from "../metadata/tmdb";
import type { TvApp } from "../tvApp";
import type { OsClient } from "../subtitles/opensubtitles";
import type { TvPresence } from "./auth";

/** Everything the HTTP layer needs, injected so tests can swap in fakes. */
export interface Deps {
  db: Database;
  repo: Repo;
  config: () => Config;
  saveConfig: (c: Config) => void;
  scanner: Scanner;
  /** Keeps the stored TMDB episode lists current (the "Missing episodes" list reads them). */
  missing: MissingChecker;
  tmdb: TmdbClient;
  os: OsClient;
  images: ImageStore;
  log: Logger;
  presence: TvPresence;
  trash: (paths: string[]) => Promise<void>;
  now: () => number;
  /** A number in [0, 1) for the random film; `Math.random` when absent. */
  random?: () => number;
  quit: () => void;
  /** The TV app this build carries, if any. */
  tvApp?: TvApp | null;
  /** Holds the computer awake while the TV uses the server; absent where this platform has no way to. */
  keepAwake?: KeepAwakeTracker;
}

/** What the HTTP layer tells the keep-awake tracker (`KeepAwake` in production). */
export interface KeepAwakeTracker {
  /** A request with the paired TV's token arrived. */
  activity(): void;
  /** A stream response started sending; the returned function ends it. */
  streamOpened(): () => void;
  holding(): boolean;
}
