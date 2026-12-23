import { expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { buildApp } from "../../src/http/app";
import { touch } from "../helpers";
import { makeDeps, NOW, raw, request, seedMovie, seedShow } from "./helpers";

function setup(overrides: Parameters<typeof makeDeps>[0] = {}) {
  const deps = makeDeps(overrides);
  return { deps, app: buildApp(deps) };
}

const post = (body: unknown) => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});
const put = (body: unknown) => ({ ...post(body), method: "PUT" });

test("progress happy path returns a session and marks watched past 90%", async () => {
  const { deps, app } = setup();
  const id = seedMovie(deps.repo, "Heat");
  const a = await request(app, `/api/items/${id}/progress`, post({ position: 100, duration: 1000 }));
  expect(a.status).toBe(200);
  expect(a.json).toEqual({ sessionId: expect.any(Number), watched: false });
  const b = await request(app, `/api/items/${id}/progress`, post({ position: 950, duration: 1000, sessionId: a.json.sessionId }));
  expect(b.json).toEqual({ sessionId: a.json.sessionId, watched: true });
  const item = await request(app, `/api/items/${id}`);
  expect(item.json.item.progress).toEqual({ position: 950, duration: 1000, watched: true });
});

test("progress without numbers is 400; missing item is 404", async () => {
  const { deps, app } = setup();
  const id = seedMovie(deps.repo, "Heat");
  expect((await request(app, `/api/items/${id}/progress`, post({ position: "1", duration: 1000 }))).status).toBe(400);
  expect((await request(app, `/api/items/${id}/progress`, post({ position: 1 }))).status).toBe(400);
  expect((await request(app, `/api/items/${id}/progress`, post({ position: 1, duration: 9, sessionId: "x" }))).status).toBe(400);
  expect((await request(app, `/api/items/${id}/progress`, { method: "POST", body: "nope" })).status).toBe(400);
  expect((await request(app, `/api/items/999/progress`, post({ position: 1, duration: 9 }))).status).toBe(404);
});

test("watched toggles are reflected in GET /api/items/:id", async () => {
  const { deps, app } = setup();
  const id = seedMovie(deps.repo, "Heat");
  expect((await request(app, `/api/items/${id}/watched`, post({ watched: true }))).status).toBe(200);
  expect((await request(app, `/api/items/${id}`)).json.item.progress).toEqual({ position: 1200, duration: 0, watched: true });
  await request(app, `/api/items/${id}/watched`, post({ watched: false }));
  expect((await request(app, `/api/items/${id}`)).json.item.progress.watched).toBe(false);
  expect((await request(app, `/api/items/${id}/watched`, post({ watched: "yes" }))).status).toBe(400);
  expect((await request(app, `/api/items/999/watched`, post({ watched: true }))).status).toBe(404);
});

test("season watched marks only that season; omitted season marks the whole show", async () => {
  const { deps, app } = setup();
  const s = seedShow(deps.repo, { title: "Lost", category: "tv", seasons: [[1, 2], [1]] });
  expect((await request(app, `/api/shows/${s.showId}/watched`, post({ watched: true, season: 1 }))).status).toBe(200);
  const watchedOf = async () =>
    (await request(app, `/api/shows/${s.showId}`)).json.seasons.map((se: any) =>
      se.episodes.map((e: any) => e.progress?.watched ?? false),
    );
  expect(await watchedOf()).toEqual([[true, true], [false]]);
  await request(app, `/api/shows/${s.showId}/watched`, post({ watched: true }));
  expect(await watchedOf()).toEqual([[true, true], [true]]);
  expect((await request(app, `/api/shows/${s.showId}/watched`, post({ watched: true, season: "1" }))).status).toBe(400);
  expect((await request(app, `/api/shows/999/watched`, post({ watched: true }))).status).toBe(404);
});

test("track choices are stored and shown on the item", async () => {
  const { deps, app } = setup();
  const id = seedMovie(deps.repo, "Heat");
  expect((await request(app, `/api/items/${id}/tracks`, post({ subtitle: "sidecar:0", audio: "1" }))).status).toBe(200);
  await request(app, `/api/items/${id}/tracks`, post({ audio: null }));
  const r = await request(app, `/api/items/${id}`);
  expect([r.json.subtitleChoice, r.json.audioChoice]).toEqual(["sidecar:0", null]);
  expect((await request(app, `/api/items/${id}/tracks`, post({ subtitle: 3 }))).status).toBe(400);
});

test("history joins item summaries and stats are returned", async () => {
  const { deps, app } = setup();
  const id = seedMovie(deps.repo, "Heat");
  deps.db.run(
    "INSERT INTO sessions(item_id, started_at, ended_at, last_position, seconds_watched) VALUES (?, ?, ?, 0, 600), (999, ?, ?, 0, 600)",
    [id, NOW - 1000, NOW, NOW - 500, NOW],
  );
  const h = await request(app, "/api/history?limit=10");
  expect(h.status).toBe(200);
  expect(h.json.entries).toHaveLength(1);
  expect(h.json.entries[0]).toMatchObject({ itemId: id, secondsWatched: 600, item: { id, title: "Heat" } });
  const s = await request(app, "/api/stats");
  expect(s.json).toMatchObject({ hoursAll: 1200 / 3600, moviesAll: 0, topShowMonth: null });
});

test("settings: defaults, partial merge, validation", async () => {
  const { app } = setup();
  const defaults = { skipBackSeconds: 10, skipForwardSeconds: 10, autoplayNext: true };
  expect((await request(app, "/api/settings")).json).toEqual(defaults);
  const r = await request(app, "/api/settings", put({ skipForwardSeconds: 30, junk: 1 }));
  expect(r.status).toBe(200);
  expect(r.json).toEqual({ ...defaults, skipForwardSeconds: 30 });
  await request(app, "/api/settings", put({ autoplayNext: false }));
  expect((await request(app, "/api/settings")).json).toEqual({ skipBackSeconds: 10, skipForwardSeconds: 30, autoplayNext: false });
  for (const bad of [{ skipForwardSeconds: 0 }, { skipBackSeconds: 301 }, { skipBackSeconds: 1.5 }, { autoplayNext: "no" }]) {
    expect((await request(app, "/api/settings", put(bad))).status).toBe(400);
  }
  expect((await request(app, "/api/settings")).json.skipForwardSeconds).toBe(30);
});

test("delete show trashes the show folder and the show is gone after rescan", async () => {
  // A trash fake that really removes the paths, so the follow-up scan does not find them again.
  const trashed: string[][] = [];
  const { deps, app } = setup({
    trash: async (paths) => {
      trashed.push(paths);
      for (const p of paths) rmSync(p, { recursive: true, force: true });
    },
  });
  const root = deps.mediaRoot;
  const s = seedShow(deps.repo, { title: "Severance", category: "tv", seasons: [[1, 2]] });
  touch(join(root, "tv/Severance/S1E1.mkv"));
  touch(join(root, "tv/Severance/S1E2.mkv"));
  touch(join(root, "tv/Severance/S1E1.en.srt"));

  const r = await request(app, `/api/shows/${s.showId}`, { method: "DELETE" });
  expect(r.status).toBe(200);
  expect(r.json).toEqual({ trashed: [join(root, "tv/Severance")] });
  expect(trashed).toEqual([[join(root, "tv/Severance")]]);
  expect((await request(app, `/api/shows/${s.showId}`)).status).toBe(404);
  await deps.scanner.scan();
  expect(existsSync(join(root, "tv/Severance"))).toBe(false);
  expect((await request(app, `/api/shows/${s.showId}`)).status).toBe(404);
  expect((await request(app, `/api/shows/${s.showId}`, { method: "DELETE" })).status).toBe(404);
});

test("delete show trashes single files when its folder holds another show's files", async () => {
  const { deps, app } = setup();
  const root = deps.mediaRoot;
  const s = seedShow(deps.repo, { title: "Mixed", category: "tv", seasons: [[1]] });
  const other = seedShow(deps.repo, { title: "Other", category: "tv", seasons: [[1]] });
  deps.db.run("UPDATE files SET rel_path = 'tv/Mixed/Other.S01E01.mkv' WHERE item_id = ?", [other.itemIds[0]![0]!]);
  touch(join(root, "tv/Mixed/S1E1.mkv"));
  touch(join(root, "tv/Mixed/S1E1.en.srt"));
  touch(join(root, "tv/Mixed/Other.S01E01.mkv"));

  const r = await request(app, `/api/shows/${s.showId}`, { method: "DELETE" });
  expect(r.json.trashed).toEqual([join(root, "tv/Mixed/S1E1.mkv"), join(root, "tv/Mixed/S1E1.en.srt")]);
  await deps.scanner.scan();
});

test("delete movie trashes the file and its sidecars; non-movie is 404; trash failure is 500", async () => {
  const { deps, app } = setup();
  const root = deps.mediaRoot;
  const id = seedMovie(deps.repo, "Heat");
  touch(join(root, "movies/Heat.mkv"));
  touch(join(root, "movies/Heat.en.srt"));
  const ep = seedShow(deps.repo, { title: "Lost", category: "tv", seasons: [[1]] }).itemIds[0]![0]!;
  expect((await request(app, `/api/movies/${ep}`, { method: "DELETE" })).status).toBe(404);

  const r = await request(app, `/api/movies/${id}`, { method: "DELETE" });
  expect(r.json).toEqual({ trashed: [join(root, "movies/Heat.mkv"), join(root, "movies/Heat.en.srt")] });
  expect(deps.trashed).toEqual([r.json.trashed]);
  expect((await request(app, `/api/items/${id}`)).status).toBe(404);
  await deps.scanner.scan();

  const failing = setup({ trash: async () => { throw new Error("Finder said no"); } });
  const m = seedMovie(failing.deps.repo, "Alien");
  touch(join(failing.deps.mediaRoot, "movies/Alien.mkv"));
  const f = await request(failing.app, `/api/movies/${m}`, { method: "DELETE" });
  expect(f.status).toBe(500);
  expect(f.json).toEqual({ error: "Finder said no" });
  expect((await request(failing.app, `/api/items/${m}`)).status).toBe(200);
});

const stored = (deps: ReturnType<typeof makeDeps>, id: number) =>
  deps.db.query("SELECT position, duration, watched FROM playback WHERE item_id = ?").get(id);

test("progress with duration 0 is accepted and leaves stored progress unchanged", async () => {
  const { deps, app } = setup();
  const id = seedMovie(deps.repo, "Heat");
  await request(app, `/api/items/${id}/progress`, post({ position: 100, duration: 1000 }));
  const r = await request(app, `/api/items/${id}/progress`, post({ position: 500, duration: 0 }));
  expect(r.status).toBe(200);
  expect(r.json.watched).toBe(false);
  expect(stored(deps, id)).toEqual({ position: 100, duration: 1000, watched: 0 });
});

test("progress with a negative position is stored as 0", async () => {
  const { deps, app } = setup();
  const id = seedMovie(deps.repo, "Heat");
  const r = await request(app, `/api/items/${id}/progress`, post({ position: -5, duration: 1000 }));
  expect(r.status).toBe(200);
  expect(r.json.watched).toBe(false);
  expect(stored(deps, id)).toEqual({ position: 0, duration: 1000, watched: 0 });
});

test("progress past the duration is clamped and counts as watched", async () => {
  const { deps, app } = setup();
  const id = seedMovie(deps.repo, "Heat");
  const r = await request(app, `/api/items/${id}/progress`, post({ position: 2000, duration: 1000 }));
  expect(r.status).toBe(200);
  expect(r.json.watched).toBe(true);
  expect(stored(deps, id)).toEqual({ position: 1000, duration: 1000, watched: 1 });
});

test("delete with the video already gone from disk trashes nothing and still hides the item", async () => {
  const { deps, app } = setup();
  const root = deps.mediaRoot;
  const gone = seedMovie(deps.repo, "Gone");
  const id = seedMovie(deps.repo, "Heat");
  touch(join(root, "movies/Heat.mkv"));

  const r = await request(app, `/api/movies/${gone}`, { method: "DELETE" });
  expect(r.status).toBe(200);
  expect(r.json).toEqual({ trashed: [] });
  expect(deps.trashed).toEqual([]);
  expect((await request(app, `/api/items/${gone}`)).status).toBe(404);
  expect((await request(app, `/api/items/${id}`)).status).toBe(200);
  await deps.scanner.scan();
});

// --- a show's audio language ---

type AudioSpec = [index: number, language: string | null, isDefault?: boolean];

/** Gives the item's file these audio tracks. */
function setAudio(deps: ReturnType<typeof setup>["deps"], itemId: number, tracks: AudioSpec[]): void {
  const file = deps.repo.filesForItem(itemId)[0]!;
  deps.repo.setFileProbe(file.id, {
    duration: 1200,
    audio: tracks.map(([index, language, isDefault]) => ({
      index, codec: "aac", language, title: null, channels: 2, default: isDefault === true, forced: false,
    })),
    subtitles: [],
  }, null);
}

/** A show whose episodes all carry an English (default) and a Japanese track. */
function dualAudioShow(deps: ReturnType<typeof setup>["deps"], episodes = 3) {
  const s = seedShow(deps.repo, { title: "Frieren", category: "anime", seasons: [Array.from({ length: episodes }, (_, i) => i + 1)] });
  const eps = s.itemIds[0]!;
  for (const id of eps) setAudio(deps, id, [[1, "eng", true], [2, "jpn"]]);
  return eps;
}

test("an audio pick on one episode makes the show's other episodes start in that language", async () => {
  const { deps, app } = setup();
  const [ep1, ep2, ep3] = dualAudioShow(deps) as [number, number, number];
  // Another release: the tracks the other way round and tagged with two-letter codes.
  setAudio(deps, ep2, [[1, "ja"], [2, "en", true]]);
  expect((await request(app, `/api/items/${ep2}`)).json.audioChoice).toBeNull();

  await request(app, `/api/items/${ep1}/tracks`, post({ subtitle: "off", audio: "audio:2" }));

  expect((await request(app, `/api/items/${ep1}`)).json.audioChoice).toBe("audio:2");
  expect((await request(app, `/api/items/${ep2}`)).json.audioChoice).toBe("audio:1");
  expect((await request(app, `/api/items/${ep3}`)).json.audioChoice).toBe("audio:2");
});

test("saving a subtitle choice with the audio track that plays anyway sets no language for the show", async () => {
  const { deps, app } = setup();
  const [ep1, ep2] = dualAudioShow(deps) as [number, number];
  // The TV sends both choices on every save; here only the subtitle changed.
  await request(app, `/api/items/${ep1}/tracks`, post({ subtitle: "embedded:3", audio: "audio:1" }));
  setAudio(deps, ep2, [[1, "jpn", true], [2, "eng"]]);
  expect((await request(app, `/api/items/${ep2}`)).json.audioChoice).toBeNull();
});

test("an episode without the show's language plays as before and does not change the language", async () => {
  const { deps, app } = setup();
  const [ep1, ep2, ep3] = dualAudioShow(deps) as [number, number, number];
  setAudio(deps, ep2, [[1, "eng", true], [2, "fre"]]);
  await request(app, `/api/items/${ep1}/tracks`, post({ audio: "audio:2" }));

  expect((await request(app, `/api/items/${ep2}`)).json.audioChoice).toBeNull();
  // A subtitle save there repeats the English track that plays by default.
  await request(app, `/api/items/${ep2}/tracks`, post({ subtitle: "off", audio: "audio:1" }));
  expect((await request(app, `/api/items/${ep2}`)).json.audioChoice).toBe("audio:1");
  expect((await request(app, `/api/items/${ep3}`)).json.audioChoice).toBe("audio:2");
});

test("switching back to another language moves the whole show, also episodes with an older choice", async () => {
  const { deps, app } = setup();
  const [ep1, ep2, ep3] = dualAudioShow(deps) as [number, number, number];
  await request(app, `/api/items/${ep1}/tracks`, post({ audio: "audio:2" }));
  await request(app, `/api/items/${ep2}/tracks`, post({ audio: "audio:1" }));

  expect((await request(app, `/api/items/${ep1}`)).json.audioChoice).toBe("audio:1");
  expect((await request(app, `/api/items/${ep3}`)).json.audioChoice).toBe("audio:1");
});

test("among several tracks of the show's language the episode's own pick is kept, else the default one", async () => {
  const { deps, app } = setup();
  const [ep1, ep2, ep3] = dualAudioShow(deps) as [number, number, number];
  for (const id of [ep2, ep3]) setAudio(deps, id, [[1, "eng", true], [2, "jpn"], [3, "jpn", true]]);
  await request(app, `/api/items/${ep1}/tracks`, post({ audio: "audio:2" }));
  await request(app, `/api/items/${ep2}/tracks`, post({ audio: "audio:2" }));

  expect((await request(app, `/api/items/${ep2}`)).json.audioChoice).toBe("audio:2");
  expect((await request(app, `/api/items/${ep3}`)).json.audioChoice).toBe("audio:3");
});

test("a pick of a track without a language tag stays with that episode", async () => {
  const { deps, app } = setup();
  const [ep1, ep2] = dualAudioShow(deps) as [number, number];
  setAudio(deps, ep1, [[1, "eng", true], [2, null]]);
  await request(app, `/api/items/${ep1}/tracks`, post({ audio: "audio:2" }));

  expect((await request(app, `/api/items/${ep1}`)).json.audioChoice).toBe("audio:2");
  expect((await request(app, `/api/items/${ep2}`)).json.audioChoice).toBeNull();
});

test("a movie's audio pick touches no other item", async () => {
  const { deps, app } = setup();
  const a = seedMovie(deps.repo, "Akira");
  const b = seedMovie(deps.repo, "Paprika");
  for (const id of [a, b]) setAudio(deps, id, [[1, "eng", true], [2, "jpn"]]);
  await request(app, `/api/items/${a}/tracks`, post({ audio: "audio:2" }));
  expect((await request(app, `/api/items/${b}`)).json.audioChoice).toBeNull();
});

// --- a show's subtitle pick ---

type SubSpec = [index: number, language: string | null, title?: string];

/** Gives the item's file these embedded subtitle tracks. */
function setSubtitles(deps: ReturnType<typeof setup>["deps"], itemId: number, tracks: SubSpec[]): void {
  const file = deps.repo.filesForItem(itemId)[0]!;
  deps.repo.setFileProbe(file.id, {
    duration: 1200,
    audio: [{ index: 1, codec: "aac", language: "eng", title: null, channels: 2, default: true, forced: false }],
    subtitles: tracks.map(([index, language, title]) => ({
      index, codec: "subrip", language, title: title ?? null, default: false, forced: false,
    })),
  }, null);
}

/** A show whose episodes all carry an Estonian and an English subtitle track. */
function subtitledShow(deps: ReturnType<typeof setup>["deps"], episodes = 3) {
  const s = seedShow(deps.repo, { title: "Severance", category: "tv", seasons: [Array.from({ length: episodes }, (_, i) => i + 1)] });
  const eps = s.itemIds[0]!;
  for (const id of eps) setSubtitles(deps, id, [[2, "est"], [3, "eng"]]);
  return eps;
}

const subtitleChoice = async (app: ReturnType<typeof setup>["app"], id: number) =>
  (await request(app, `/api/items/${id}`)).json.subtitleChoice;

test("a subtitle pick on one episode makes the show's other episodes start with that language", async () => {
  const { deps, app } = setup();
  const [ep1, ep2, ep3] = subtitledShow(deps) as [number, number, number];
  // Another release: the tracks the other way round and tagged with two-letter codes.
  setSubtitles(deps, ep2, [[2, "en"], [3, "et"]]);
  expect(await subtitleChoice(app, ep2)).toBeNull();

  await request(app, `/api/items/${ep1}/tracks`, post({ subtitle: "embedded:2" }));

  expect(await subtitleChoice(app, ep1)).toBe("embedded:2");
  expect(await subtitleChoice(app, ep2)).toBe("embedded:3");
  expect(await subtitleChoice(app, ep3)).toBe("embedded:2");
});

test("turning subtitles off on one episode turns them off for the show, until a track is picked again", async () => {
  const { deps, app } = setup();
  const [ep1, ep2, ep3] = subtitledShow(deps) as [number, number, number];
  await request(app, `/api/items/${ep1}/tracks`, post({ subtitle: "embedded:3" }));
  await request(app, `/api/items/${ep2}/tracks`, post({ subtitle: "off" }));
  expect(await subtitleChoice(app, ep1)).toBe("off");
  expect(await subtitleChoice(app, ep3)).toBe("off");

  await request(app, `/api/items/${ep3}/tracks`, post({ subtitle: "embedded:3" }));
  expect(await subtitleChoice(app, ep1)).toBe("embedded:3");
  expect(await subtitleChoice(app, ep2)).toBe("embedded:3");
});

test("a picked subtitle file carries over to the next episode's file of that language", async () => {
  const { deps, app } = setup();
  const [ep1, ep2] = subtitledShow(deps, 2) as [number, number];
  for (const name of ["S1E1.et.srt", "S1E2.et.srt"]) touch(join(deps.mediaRoot, "tv/Severance", name), 16);
  await request(app, `/api/items/${ep1}/tracks`, post({ subtitle: "sidecar:S1E1.et.srt" }));
  expect(await subtitleChoice(app, ep2)).toBe("sidecar:S1E2.et.srt");
});

test("an episode without the picked language keeps its own choice", async () => {
  const { deps, app } = setup();
  const [ep1, ep2] = subtitledShow(deps, 2) as [number, number];
  setSubtitles(deps, ep2, [[2, "fin"]]);
  await request(app, `/api/items/${ep1}/tracks`, post({ subtitle: "embedded:3" }));
  expect(await subtitleChoice(app, ep2)).toBeNull();
});

test("a save that carries both choices, or names no track, sets no pick for the show", async () => {
  const { deps, app } = setup();
  const [ep1, ep2] = subtitledShow(deps, 2) as [number, number];
  // An older TV app sends both choices on every save and does not say which one was picked.
  await request(app, `/api/items/${ep1}/tracks`, post({ subtitle: "embedded:2", audio: "audio:1" }));
  await request(app, `/api/items/${ep1}/tracks`, post({ subtitle: "embedded:9" }));
  expect(await subtitleChoice(app, ep2)).toBeNull();
});

test("a movie's subtitle pick touches no other item", async () => {
  const { deps, app } = setup();
  const a = seedMovie(deps.repo, "Akira");
  const b = seedMovie(deps.repo, "Paprika");
  for (const id of [a, b]) setSubtitles(deps, id, [[2, "est"], [3, "eng"]]);
  await request(app, `/api/items/${a}/tracks`, post({ subtitle: "embedded:2" }));
  expect(await subtitleChoice(app, a)).toBe("embedded:2");
  expect(await subtitleChoice(app, b)).toBeNull();
});

// --- an audio pick of the file's default track, while the player plays another one ---

test("picking the file's default-flagged track sets the show's language when the save carries the audio alone", async () => {
  const { deps, app } = setup();
  const s = seedShow(deps.repo, { title: "Mushishi", category: "anime", seasons: [[1, 2]] });
  const [ep1, ep2] = s.itemIds[0] as [number, number];
  // Japanese carries the default flag, but the player starts in English (it follows the TV's language, not
  // the flag), so nothing tells the server that English is what plays.
  for (const id of [ep1, ep2]) setAudio(deps, id, [[1, "jpn", true], [2, "eng"]]);

  await request(app, `/api/items/${ep1}/tracks`, post({ audio: "audio:1" }));

  expect((await request(app, `/api/items/${ep2}`)).json.audioChoice).toBe("audio:1");
});

// Keep-alive: the TV pings while the player is paused on screen, so the server's computer stays awake.

test("GET /api/ping answers 204 with no body, only to the paired TV", async () => {
  const { app } = setup();
  const res = await raw(app, "/api/ping");
  expect(res.status).toBe(204);
  expect(await res.text()).toBe("");
  expect((await raw(app, "/api/ping", { headers: { Authorization: "" } })).status).toBe(401);
});

test("a ping counts as TV activity", async () => {
  let activity = 0;
  const { deps, app } = setup({ keepAwake: { activity: () => { activity++; }, streamOpened: () => () => {}, holding: () => false } });
  expect((await raw(app, "/api/ping")).status).toBe(204);
  expect(activity).toBe(1);
  expect(deps.presence.lastSeenAt).toBe(NOW);
});

test("the collection watched route marks and unmarks every film of the collection and nothing else", async () => {
  const { deps, app } = setup();
  deps.repo.upsertCollection({ id: 119, name: "Trilogy", poster_path: null, backdrop_path: null });
  const films = ["One", "Two", "Three"].map((t) => {
    const id = seedMovie(deps.repo, t);
    deps.db.run("UPDATE items SET collection_id = 119, tmdb_id = 5 WHERE id = ?", [id]);
    return id;
  });
  const other = seedMovie(deps.repo, "Other");
  const watched = async (id: number) => (await request(app, `/api/items/${id}`)).json.item.progress?.watched === true;

  const on = await request(app, "/api/categories/movies/collections/119/watched", post({ watched: true }));
  expect(on.status).toBe(200);
  expect(on.json).toEqual({ ok: true });
  expect(await Promise.all(films.map(watched))).toEqual([true, true, true]);
  expect(await watched(other)).toBe(false);

  await request(app, "/api/categories/movies/collections/119/watched", post({ watched: false }));
  expect(await Promise.all(films.map(watched))).toEqual([false, false, false]);
  expect(await watched(other)).toBe(false);
});

test("the collection watched route is 404 for an unknown collection and 400 without a boolean", async () => {
  const { deps, app } = setup();
  deps.repo.upsertCollection({ id: 119, name: "Trilogy", poster_path: null, backdrop_path: null });
  for (const t of ["One", "Two"]) {
    deps.db.run("UPDATE items SET collection_id = 119, tmdb_id = 5 WHERE id = ?", [seedMovie(deps.repo, t)]);
  }
  expect((await request(app, "/api/categories/movies/collections/7/watched", post({ watched: true }))).status).toBe(404);
  expect((await request(app, "/api/categories/tv/collections/119/watched", post({ watched: true }))).status).toBe(404);
  expect((await request(app, "/api/categories/movies/collections/119/watched", post({ watched: "yes" }))).status).toBe(400);
});
