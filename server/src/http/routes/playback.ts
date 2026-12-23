import { Hono } from "hono";
import { stat } from "node:fs/promises";
import { libraryFilePath } from "../../config";
import type { FileRow } from "../../library/repo";
import { pickedLanguage, trackLanguage } from "../../playback/audio";
import { listHistory, stats } from "../../playback/history";
import { reportProgress, setSeasonWatched, setShowWatched, setTrackChoice, setWatched } from "../../playback/progress";
import { pickOf } from "../../playback/subtitle";
import { listSidecars } from "../../subtitles/sidecar";
import type { DeleteResponse, HistoryResponse, ProgressResponse, Settings } from "../../types";
import { jsonBody } from "../body";
import type { Deps } from "../deps";
import { HttpError } from "../errors";
import { audioOf, categoryParam, collectionFilms, liveFiles, liveItem, liveShow, parseId, parseJson, subtitleTracks, toItemSummary } from "./catalog";

const SETTINGS_KEY = "client";
const DEFAULT_SETTINGS: Settings = { skipBackSeconds: 10, skipForwardSeconds: 10, autoplayNext: true };

const isSkip = (v: unknown) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 300;
/** `undefined` (leave unchanged), `null` (clear) or a string. */
const isChoice = (v: unknown) => v === undefined || v === null || typeof v === "string";

function readSettings(deps: Deps): Settings {
  return { ...DEFAULT_SETTINGS, ...parseJson<Partial<Settings>>(deps.repo.getSetting(SETTINGS_KEY), {}) };
}

/** Video files and their sidecar subtitles, as absolute paths. Nothing once the library folder is gone from the settings. */
async function fileTargets(deps: Deps, f: FileRow): Promise<string[]> {
  const abs = libraryFilePath(deps.config().libraries, f.rel_path);
  if (!abs) return [];
  try {
    return [abs, ...(await listSidecars(abs)).map((t) => t.path)];
  } catch {
    return [abs]; // folder unreadable or gone: trash just the video
  }
}

/**
 * What to send to the bin for `files`. With `folders`, a top-level folder below the library folder
 * (`tv/Severance`) whose every live video belongs to `files` is trashed whole instead of file by file.
 */
/** `<library id>/<top-level folder>` of a file at least one folder deep, else null. */
function topFolderOf(relPath: string): string | null {
  const parts = relPath.split("/");
  return parts.length >= 3 ? `${parts[0]}/${parts[1]}` : null;
}

async function trashTargets(deps: Deps, files: FileRow[], folders: boolean): Promise<string[]> {
  const libraries = deps.config().libraries;
  const ours = new Set(files.map((f) => f.id));
  // Top-level folders whose every live video is among `files`, computed once over the library.
  const wholeFolders = new Set<string>();
  if (folders) {
    const foreign = new Set<string>();
    for (const x of deps.repo.listLiveFiles()) {
      const folder = topFolderOf(x.rel_path);
      if (folder && !ours.has(x.id)) foreign.add(folder);
    }
    for (const f of files) {
      const folder = topFolderOf(f.rel_path);
      if (folder && !foreign.has(folder) && libraryFilePath(libraries, folder)) wholeFolders.add(folder);
    }
  }
  const out = new Set<string>();
  for (const folder of wholeFolders) out.add(libraryFilePath(libraries, folder)!);
  for (const f of files) {
    const folder = topFolderOf(f.rel_path);
    if (folder && wholeFolders.has(folder)) continue;
    for (const p of await fileTargets(deps, f)) out.add(p);
  }
  return [...out];
}

const exists = (p: string) => stat(p).then(() => true, () => false);

async function trashFiles(deps: Deps, files: FileRow[], folders: boolean): Promise<string[]> {
  const targets = await trashTargets(deps, files, folders);
  // Paths already gone from disk are skipped; the rows are still marked deleted below.
  const present = await Promise.all(targets.map(exists));
  const paths = targets.filter((_, i) => present[i]);
  try {
    if (paths.length > 0) await deps.trash(paths);
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    deps.log.error("trash failed", { paths, error });
    throw new HttpError(500, error);
  }
  const now = deps.now();
  deps.db.transaction(() => {
    for (const f of files) deps.repo.setFileDeleted(f.id, now);
    deps.repo.hideEmpty(now);
  })();
  deps.log.info("trashed", { paths });
  void deps.scanner.scan();
  return paths;
}

const liveFilesOf = (deps: Deps, itemIds: number[]): FileRow[] =>
  itemIds.flatMap((id) => deps.repo.filesForItem(id)).filter((f) => f.deleted_at === null);

export function playbackRoutes(deps: Deps): Hono {
  const r = new Hono();

  r.post("/items/:id/progress", async (c) => {
    const item = liveItem(deps, parseId(c.req.param("id")));
    const b = await jsonBody(c);
    if (typeof b.position !== "number" || typeof b.duration !== "number") {
      throw new HttpError(400, "position and duration must be numbers");
    }
    if (b.sessionId != null && typeof b.sessionId !== "number") throw new HttpError(400, "sessionId must be a number");
    const res: ProgressResponse = reportProgress(deps.db, {
      itemId: item.id, position: b.position, duration: b.duration, sessionId: b.sessionId ?? null, now: deps.now(),
    });
    return c.json(res);
  });

  r.post("/items/:id/watched", async (c) => {
    const item = liveItem(deps, parseId(c.req.param("id")));
    const b = await jsonBody(c);
    if (typeof b.watched !== "boolean") throw new HttpError(400, "watched must be a boolean");
    setWatched(deps.db, item.id, b.watched, deps.now());
    return c.json({ ok: true });
  });

  r.post("/categories/:category/collections/:id/watched", async (c) => {
    const { films } = collectionFilms(deps, categoryParam(c.req.param("category")), parseId(c.req.param("id")));
    const b = await jsonBody(c);
    if (typeof b.watched !== "boolean") throw new HttpError(400, "watched must be a boolean");
    const now = deps.now();
    deps.db.transaction(() => {
      for (const f of films) setWatched(deps.db, f.id, b.watched as boolean, now);
    })();
    return c.json({ ok: true });
  });

  r.post("/shows/:id/watched", async (c) => {
    const show = liveShow(deps, parseId(c.req.param("id")));
    const b = await jsonBody(c);
    if (typeof b.watched !== "boolean") throw new HttpError(400, "watched must be a boolean");
    if (b.season !== undefined && !Number.isInteger(b.season)) throw new HttpError(400, "season must be an integer");
    if (b.season === undefined) setShowWatched(deps.db, show.id, b.watched, deps.now());
    else setSeasonWatched(deps.db, show.id, b.season as number, b.watched, deps.now());
    return c.json({ ok: true });
  });

  r.post("/items/:id/tracks", async (c) => {
    const item = liveItem(deps, parseId(c.req.param("id")));
    const b = await jsonBody(c);
    if (!isChoice(b.subtitle) || !isChoice(b.audio)) throw new HttpError(400, "subtitle and audio must be strings or null");
    // An audio pick on an episode sets its language for the whole show; read before the choice below is stored.
    // A save of the audio alone is a pick. One that carries the subtitle too may only repeat the track that
    // plays, which the server can but guess (`pickedLanguage`).
    if (typeof b.audio === "string" && item.show_id !== null) {
      const audio = audioOf(deps, item, liveFiles(deps.repo.filesForItem(item.id))[0]);
      const language = b.subtitle === undefined
        ? trackLanguage(audio.tracks, b.audio)
        : pickedLanguage(audio.tracks, audio.choice, b.audio);
      if (language !== null) deps.repo.setShowAudioLanguage(item.show_id, language);
    }
    // A subtitle pick on an episode (a track, or off) is the show's pick from then on. Only a save of the
    // subtitle alone is one: a client that sends both choices together does not say which of them was picked.
    if (typeof b.subtitle === "string" && b.audio === undefined && item.show_id !== null) {
      const file = liveFiles(deps.repo.filesForItem(item.id))[0];
      const pick = pickOf(file ? await subtitleTracks(deps, item.id, file) : [], b.subtitle);
      if (pick !== null) deps.repo.setShowSubtitlePick(item.show_id, JSON.stringify(pick));
    }
    setTrackChoice(deps.db, item.id, { subtitle: b.subtitle as string | null | undefined, audio: b.audio as string | null | undefined });
    return c.json({ ok: true });
  });

  r.get("/history", (c) => {
    const raw = c.req.query("limit");
    const limit = raw === undefined ? undefined : Number(raw);
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit <= 0)) throw new HttpError(400, "Invalid limit");
    const entries: HistoryResponse["entries"] = [];
    for (const e of listHistory(deps.db, limit)) {
      const item = deps.repo.getItem(e.itemId);
      if (item) entries.push({ ...e, item: toItemSummary(deps, item) });
    }
    return c.json({ entries } satisfies HistoryResponse);
  });

  r.get("/stats", (c) => c.json(stats(deps.db, deps.now())));

  // Keep-alive of a paused player: `apiGuard` has counted it as TV activity already; nothing else to do.
  r.get("/ping", (c) => c.body(null, 204));

  r.get("/settings", (c) => c.json(readSettings(deps)));

  r.put("/settings", async (c) => {
    const b = await jsonBody(c);
    const next = readSettings(deps);
    for (const key of ["skipBackSeconds", "skipForwardSeconds"] as const) {
      if (b[key] === undefined) continue;
      if (!isSkip(b[key])) throw new HttpError(400, `${key} must be an integer from 1 to 300`);
      next[key] = b[key] as number;
    }
    if (b.autoplayNext !== undefined) {
      if (typeof b.autoplayNext !== "boolean") throw new HttpError(400, "autoplayNext must be a boolean");
      next.autoplayNext = b.autoplayNext;
    }
    deps.repo.setSetting(SETTINGS_KEY, JSON.stringify(next));
    return c.json(next);
  });

  r.delete("/shows/:id", async (c) => {
    const show = liveShow(deps, parseId(c.req.param("id")));
    const ids = deps.repo.listEpisodes(show.id, { includeDeleted: true }).map((i) => i.id);
    return c.json({ trashed: await trashFiles(deps, liveFilesOf(deps, ids), true) } satisfies DeleteResponse);
  });

  r.delete("/movies/:id", async (c) => {
    const item = liveItem(deps, parseId(c.req.param("id")));
    if (item.type !== "movie") throw new HttpError(404, "Movie not found");
    return c.json({ trashed: await trashFiles(deps, liveFilesOf(deps, [item.id]), false) } satisfies DeleteResponse);
  });

  return r;
}
