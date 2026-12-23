import { expect, spyOn, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { buildApp } from "../../src/http/app";
import type { Scanner } from "../../src/library/scanner";
import { join } from "node:path";
import { makeDeps, request, seedMovie, seedShow } from "./helpers";
import { tmpDir, touch } from "../helpers";

const LOCAL = { remoteAddr: "127.0.0.1" };
const MASK = "••••";
const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});
const idleStatus = (s: Scanner) => Promise.resolve(s.status());

test("non-loopback callers get 403 on admin routes and the page", async () => {
  const app = buildApp(makeDeps());
  for (const path of ["/admin", "/admin/api/status", "/admin/api/config"]) {
    const r = await request(app, path, undefined, { remoteAddr: "192.168.1.20" });
    expect(r.status).toBe(403);
    expect(r.json).toEqual({ error: "admin is localhost only" });
  }
  // unknown address is treated as remote; X-Forwarded-For is never trusted
  const unknown = await request(app, "/admin/api/status", { headers: { "X-Forwarded-For": "127.0.0.1" } });
  expect(unknown.status).toBe(403);
  for (const addr of ["::1", "::ffff:127.0.0.1"]) {
    expect((await request(app, "/admin/api/status", undefined, { remoteAddr: addr })).status).toBe(200);
  }
});

test("a loopback caller with a non-local Host header gets 403", async () => {
  const app = buildApp(makeDeps());
  for (const host of ["evil.example:8765", "192.168.1.5:8765", "localhost.evil.example"]) {
    const r = await request(app, "/admin/api/status", { headers: { Host: host } }, LOCAL);
    expect(r.status).toBe(403);
    expect(r.json).toEqual({ error: "admin is localhost only" });
  }
  for (const host of ["localhost", "localhost:8765", "127.0.0.1:8765", "[::1]:8765", "LOCALHOST:1"]) {
    expect((await request(app, "/admin/api/status", { headers: { Host: host } }, LOCAL)).status).toBe(200);
  }
  // no Host header (tests, HTTP/1.0): the request URL's host decides
  expect((await request(app, "http://evil.example/admin/api/status", undefined, LOCAL)).status).toBe(403);
});

test("remote address falls back to the Bun server's requestIP", async () => {
  const app = buildApp(makeDeps());
  const server = { requestIP: () => ({ address: "127.0.0.1", family: "IPv4", port: 1 }) };
  expect((await request(app, "/admin/api/status", undefined, { server })).status).toBe(200);
  const remote = { requestIP: () => ({ address: "10.0.0.5", family: "IPv4", port: 1 }) };
  expect((await request(app, "/admin/api/status", undefined, { server: remote })).status).toBe(403);
});

test("status reports config, scan state and counts from seeded data", async () => {
  const deps = makeDeps();
  deps.saveConfig({ ...deps.config(), tmdbApiKey: "k" });
  seedShow(deps.repo, { title: "Show A", category: "tv", seasons: [[1]] });
  seedShow(deps.repo, { title: "Show B", category: "tv", seasons: [[1, 2]] });
  seedShow(deps.repo, { title: "Anime A", category: "anime", seasons: [[1]] });
  seedMovie(deps.repo, "Film A");
  const app = buildApp(deps);
  const r = await request(app, "/admin/api/status", undefined, LOCAL);
  expect(r.status).toBe(200);
  expect(r.json).toMatchObject({
    version: "1",
    port: 8765,
    libraries: deps.config().libraries.map((l) => ({ ...l, found: false })),
    scan: { state: "idle" },
    counts: { tv: 2, anime: 1, movies: 1 },
    lastScanError: null,
    tmdbConfigured: true,
    opensubtitlesConfigured: false,
  });
  expect(Array.isArray(r.json.lanAddresses)).toBe(true);
  for (const a of r.json.lanAddresses) expect(a).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
  expect(r.json.lanAddresses).not.toContain("127.0.0.1");
});

test("config GET masks secrets and PUT with masked values keeps the stored secrets", async () => {
  const deps = makeDeps();
  deps.saveConfig({
    ...deps.config(),
    tmdbApiKey: "tmdb-secret",
    opensubtitles: { apiKey: "os-key", username: "me", password: "pw" },
  });
  const app = buildApp(deps);
  const g = await request(app, "/admin/api/config", undefined, LOCAL);
  expect(g.status).toBe(200);
  expect(g.json).toEqual({
    libraries: deps.config().libraries,
    port: 8765,
    tmdbApiKey: MASK,
    opensubtitles: { apiKey: MASK, username: "me", password: MASK },
    startWithWindows: true,
    setupDone: false,
    keepAwake: true,
  });

  const scan = spyOn(deps.scanner, "scan").mockImplementation(() => idleStatus(deps.scanner));
  const p = await request(
    app,
    "/admin/api/config",
    json("PUT", { ...g.json, opensubtitles: { ...g.json.opensubtitles, username: "you" } }),
    LOCAL,
  );
  expect(p.status).toBe(200);
  expect(p.json).toEqual({ restartRequired: false });
  expect(deps.config().tmdbApiKey).toBe("tmdb-secret");
  expect(deps.config().opensubtitles).toEqual({ apiKey: "os-key", username: "you", password: "pw" });
  expect(scan).not.toHaveBeenCalled();

  const empty = await request(app, "/admin/api/config", json("PUT", { tmdbApiKey: "" }), LOCAL);
  expect(empty.status).toBe(200);
  expect(deps.config().tmdbApiKey).toBe("");
  expect((await request(app, "/admin/api/config", undefined, LOCAL)).json.tmdbApiKey).toBe("");
});

test("config PUT with a new library list saves it and triggers a scan; port change requires restart", async () => {
  const deps = makeDeps();
  const scan = spyOn(deps.scanner, "scan").mockImplementation(() => idleStatus(deps.scanner));
  const app = buildApp(deps);
  const [tv] = deps.config().libraries;
  const body = { libraries: [tv, { path: "  D:\\October Movies  ", category: "movies" }], port: 9000 };
  const r = await request(app, "/admin/api/config", json("PUT", body), LOCAL);
  expect(r.status).toBe(200);
  expect(r.json).toEqual({ restartRequired: true });
  expect(deps.config().port).toBe(9000);
  const libs = deps.config().libraries;
  expect(libs.length).toBe(2);
  expect(libs[0]).toEqual(tv);
  expect(libs[1]).toMatchObject({ path: "D:\\October Movies", category: "movies" });
  expect(libs[1]!.id).toMatch(/^lib-[0-9a-f]{8}$/);
  expect(scan).toHaveBeenCalledTimes(1);

  // the same list again: nothing changes and no scan starts
  const again = await request(app, "/admin/api/config", json("PUT", { libraries: libs }), LOCAL);
  expect(again.status).toBe(200);
  expect(deps.config().libraries).toEqual(libs);
  expect(scan).toHaveBeenCalledTimes(1);
});

test("config PUT with a new TMDB key resets unmatched attempts and triggers a scan", async () => {
  const deps = makeDeps();
  const unmatched = seedShow(deps.repo, { title: "Mystery", category: "tv", seasons: [[1]] });
  deps.repo.setShowMatchError(unmatched.showId, "No TMDB match", 10);
  const movieId = seedMovie(deps.repo, "Odd Film");
  deps.repo.setItemMatchError(movieId, "TMDB 401", 10);
  const matched = seedShow(deps.repo, { title: "Known", category: "tv", seasons: [[1]] });
  deps.repo.updateShowMeta(matched.showId, { tmdb_id: 42 });
  deps.repo.setShowMatchError(matched.showId, null, 10);
  const scan = spyOn(deps.scanner, "scan").mockImplementation(() => idleStatus(deps.scanner));
  const app = buildApp(deps);

  const same = await request(app, "/admin/api/config", json("PUT", { tmdbApiKey: MASK }), LOCAL);
  expect(same.status).toBe(200);
  expect(scan).not.toHaveBeenCalled();
  expect(deps.repo.getShow(unmatched.showId)!.match_attempted_at).toBe(10);

  const r = await request(app, "/admin/api/config", json("PUT", { tmdbApiKey: "new-key" }), LOCAL);
  expect(r.status).toBe(200);
  expect(scan).toHaveBeenCalledTimes(1);
  expect(deps.repo.getShow(unmatched.showId)).toMatchObject({ match_attempted_at: null, match_error: null });
  expect(deps.repo.getItem(movieId)).toMatchObject({ match_attempted_at: null, match_error: null });
  expect(deps.repo.getItem(unmatched.itemIds[0]![0]!)!.match_attempted_at).toBeNull();
  expect(deps.repo.getShow(matched.showId)!.match_attempted_at).toBe(10);
});

test("config PUT keeps a known library's id and type, strips quotes, and accepts an empty list", async () => {
  const deps = makeDeps();
  spyOn(deps.scanner, "scan").mockImplementation(() => idleStatus(deps.scanner));
  const app = buildApp(deps);
  const [tv] = deps.config().libraries;
  const moved = { id: tv!.id, path: ' "E:\\My TV" ', category: "anime" };
  expect((await request(app, "/admin/api/config", json("PUT", { libraries: [moved] }), LOCAL)).status).toBe(200);
  expect(deps.config().libraries).toEqual([{ id: "tv", path: "E:\\My TV", category: "tv" }]);
  expect((await request(app, "/admin/api/config", json("PUT", { libraries: [] }), LOCAL)).status).toBe(200);
  expect(deps.config().libraries).toEqual([]);
});

test("config PUT rejects bad libraries", async () => {
  const deps = makeDeps();
  spyOn(deps.scanner, "scan").mockImplementation(() => idleStatus(deps.scanner));
  const app = buildApp(deps);
  const before = deps.config().libraries;
  const tv = before[0]!;
  const cases: [unknown, string][] = [
    [{ libraries: "x" }, "libraries must be an array"],
    [{ libraries: [{ path: "", category: "tv" }] }, "Library folder path is required"],
    [{ libraries: [{ path: '""', category: "tv" }] }, "Library folder path is required"],
    [{ libraries: [{ path: "D:\\X", category: "photos" }] }, "Library type must be tv, anime or movies"],
    [{ libraries: [{ id: "lib-nope", path: "D:\\X", category: "tv" }] }, "Unknown library id: lib-nope"],
    [{ libraries: [tv, tv] }, "Duplicate library id: tv"],
    [{ libraries: [tv, { path: tv.path, category: "movies" }] }, `${tv.path} is already a library folder`],
    [{ libraries: [tv, { path: join(tv.path, "Sub"), category: "movies" }] }, `${join(tv.path, "Sub")} is inside the library folder ${tv.path}`],
    [{ libraries: [tv, { path: deps.mediaRoot, category: "movies" }] }, `${deps.mediaRoot} contains the library folder ${tv.path}`],
    [{ startWithWindows: "yes" }, "startWithWindows must be a boolean"],
  ];
  for (const [body, error] of cases) {
    const r = await request(app, "/admin/api/config", json("PUT", body), LOCAL);
    expect([r.status, r.json]).toEqual([400, { error }]);
  }
  expect(deps.config().libraries).toEqual(before);
});

test("config PUT saves startWithWindows without starting a scan", async () => {
  const deps = makeDeps();
  const scan = spyOn(deps.scanner, "scan").mockImplementation(() => idleStatus(deps.scanner));
  const app = buildApp(deps);
  expect((await request(app, "/admin/api/config", json("PUT", { startWithWindows: false }), LOCAL)).status).toBe(200);
  expect(deps.config().startWithWindows).toBe(false);
  expect((await request(app, "/admin/api/config", undefined, LOCAL)).json.startWithWindows).toBe(false);
  expect(scan).not.toHaveBeenCalled();
});

test("status lists each library folder with whether it exists", async () => {
  const deps = makeDeps();
  const app = buildApp(deps);
  const existing = tmpDir();
  deps.saveConfig({
    ...deps.config(),
    libraries: [
      { id: "lib-11111111", path: existing, category: "movies" },
      { id: "lib-22222222", path: join(existing, "nope"), category: "tv" },
    ],
  });
  const r = await request(app, "/admin/api/status", undefined, LOCAL);
  expect(r.json.libraries).toEqual([
    { id: "lib-11111111", path: existing, category: "movies", found: true },
    { id: "lib-22222222", path: join(existing, "nope"), category: "tv", found: false },
  ]);
});

test("config PUT rejects an invalid port", async () => {
  const deps = makeDeps();
  const app = buildApp(deps);
  for (const port of [0, 65536, 80.5, "8080"]) {
    const r = await request(app, "/admin/api/config", json("PUT", { port }), LOCAL);
    expect(r.status).toBe(400);
  }
  expect(deps.config().port).toBe(8765);
});

test("unmatched lists shows and movies without a tmdb id, not hidden", async () => {
  const deps = makeDeps();
  const { showId } = seedShow(deps.repo, { title: "Mystery", category: "anime", seasons: [[1, 2]] });
  deps.repo.setShowMatchError(showId, "No TMDB match", 1);
  const matched = seedShow(deps.repo, { title: "Known", category: "tv", seasons: [[1]] });
  deps.repo.updateShowMeta(matched.showId, { tmdb_id: 42 });
  const hidden = seedShow(deps.repo, { title: "Gone", category: "tv", seasons: [[1]] });
  deps.repo.setShowDeleted(hidden.showId, 5);
  const movieId = seedMovie(deps.repo, "Odd Film");
  const app = buildApp(deps);
  const r = await request(app, "/admin/api/unmatched", undefined, LOCAL);
  expect(r.status).toBe(200);
  const none = { lowConfidence: false, tmdbId: null, matchedTitle: null, posterPath: null };
  expect(r.json.shows).toEqual([
    { id: showId, parsedTitle: "Mystery", year: null, category: "anime", error: "No TMDB match", fileCount: 2, ...none },
  ]);
  expect(r.json.movies).toEqual([
    { id: movieId, parsedTitle: "Odd Film", year: null, category: "movies", error: null, ...none },
  ]);
});

test("unmatched also lists low-confidence matches, flagged", async () => {
  const deps = makeDeps();
  const { showId } = seedShow(deps.repo, { title: "Sousou no Frieren", category: "anime", seasons: [[1]] });
  deps.repo.updateShowMeta(showId, { tmdb_id: 209867, title: "Frieren: Beyond Journey's End", poster_path: "/frieren.jpg" });
  deps.repo.setShowMatchError(showId, "Low-confidence match: Frieren: Beyond Journey's End", 1);
  const movieId = seedMovie(deps.repo, "Sen to Chihiro");
  deps.repo.updateItemMeta(movieId, { tmdb_id: 129, title: "Spirited Away", poster_path: "/spirited.jpg" });
  deps.repo.setItemMatchError(movieId, "Low-confidence match: Spirited Away", 1);
  const app = buildApp(deps);
  const r = await request(app, "/admin/api/unmatched", undefined, LOCAL);
  expect(r.json.shows).toEqual([
    {
      id: showId, parsedTitle: "Sousou no Frieren", year: null, category: "anime",
      error: "Low-confidence match: Frieren: Beyond Journey's End", fileCount: 1,
      lowConfidence: true, tmdbId: 209867, matchedTitle: "Frieren: Beyond Journey's End", posterPath: "/frieren.jpg",
    },
  ]);
  expect(r.json.movies).toMatchObject([
    { id: movieId, lowConfidence: true, tmdbId: 129, matchedTitle: "Spirited Away", posterPath: "/spirited.jpg" },
  ]);
});

test("tmdb search validates input and maps TMDB failures to 503", async () => {
  const deps = makeDeps();
  const app = buildApp(deps);
  expect((await request(app, "/admin/api/tmdb/search?type=book&q=x", undefined, LOCAL)).status).toBe(400);
  expect((await request(app, "/admin/api/tmdb/search?type=tv&q=", undefined, LOCAL)).status).toBe(400);
  const down = await request(app, "/admin/api/tmdb/search?type=tv&q=Lost", undefined, LOCAL);
  expect(down.status).toBe(503);
  expect(typeof down.json.error).toBe("string");

  const results = [{ id: 7, title: "Lost", originalTitle: null, year: 2004, popularity: 1, posterPath: null }];
  const search = spyOn(deps.tmdb, "searchMovie").mockResolvedValue(results);
  const ok = await request(app, "/admin/api/tmdb/search?type=movie&q=Lost&year=2004", undefined, LOCAL);
  expect(ok.status).toBe(200);
  expect(ok.json).toEqual(results);
  expect(search).toHaveBeenCalledWith("Lost", 2004);
});

test("match on a show sets the override, clears show and episode match state, triggers a scan", async () => {
  const deps = makeDeps();
  const { showId, itemIds } = seedShow(deps.repo, { title: "Mystery", category: "tv", seasons: [[1, 2]] });
  deps.repo.updateShowMeta(showId, { tmdb_id: 1 });
  deps.repo.setShowMatchError(showId, "wrong", 10);
  for (const id of itemIds.flat()) {
    deps.repo.updateItemMeta(id, { tmdb_id: 100 + id });
    deps.repo.setItemMatchError(id, "Not on TMDB", 10);
  }
  const scan = spyOn(deps.scanner, "scan").mockImplementation(() => idleStatus(deps.scanner));
  const app = buildApp(deps);
  const r = await request(app, "/admin/api/match", json("POST", { type: "show", id: showId, tmdbId: 555 }), LOCAL);
  expect(r.status).toBe(202);
  expect(r.json).toEqual({ ok: true });
  const show = deps.repo.getShow(showId)!;
  expect(deps.repo.getOverride(show.parsed_key)).toEqual({ parsed_key: show.parsed_key, item_type: "show", tmdb_id: 555 });
  expect(show).toMatchObject({ tmdb_id: null, match_attempted_at: null, match_error: null });
  for (const id of itemIds.flat()) {
    expect(deps.repo.getItem(id)).toMatchObject({ tmdb_id: null, match_attempted_at: null, match_error: null });
  }
  expect(scan).toHaveBeenCalledTimes(1);
});

test("match on a movie sets a movie override and clears its tmdb id; missing entity is 404", async () => {
  const deps = makeDeps();
  const movieId = seedMovie(deps.repo, "Odd Film");
  deps.repo.updateItemMeta(movieId, { tmdb_id: 9 });
  deps.repo.setItemMatchError(movieId, null, 10);
  spyOn(deps.scanner, "scan").mockImplementation(() => idleStatus(deps.scanner));
  const app = buildApp(deps);
  const r = await request(app, "/admin/api/match", json("POST", { type: "movie", id: movieId, tmdbId: 77 }), LOCAL);
  expect(r.status).toBe(202);
  expect(deps.repo.getOverride("movie:odd film")).toMatchObject({ item_type: "movie", tmdb_id: 77 });
  expect(deps.repo.getItem(movieId)).toMatchObject({ tmdb_id: null, match_attempted_at: null });

  expect((await request(app, "/admin/api/match", json("POST", { type: "movie", id: 9999, tmdbId: 1 }), LOCAL)).status).toBe(404);
  expect((await request(app, "/admin/api/match", json("POST", { type: "show", id: 9999, tmdbId: 1 }), LOCAL)).status).toBe(404);
  expect((await request(app, "/admin/api/match", json("POST", { type: "x", id: movieId, tmdbId: 1 }), LOCAL)).status).toBe(400);
});

test("admin scan, log and quit", async () => {
  const deps = makeDeps();
  mkdirSync(deps.mediaRoot, { recursive: true });
  const movieId = seedMovie(deps.repo, "Odd Film");
  deps.repo.setItemMatchError(movieId, "No TMDB match", 10);
  const app = buildApp(deps);
  const s = await request(app, "/admin/api/scan", { method: "POST" }, LOCAL);
  expect(s.status).toBe(202);
  expect(s.json.status.state).toBe("scanning");
  // the manual rescan clears the back-off before scanning
  expect(deps.repo.getItem(movieId)!.match_attempted_at).toBeNull();
  await deps.scanner.scan();

  deps.log.info("hello admin");
  const l = await request(app, "/admin/api/log?n=1", undefined, LOCAL);
  expect(l.status).toBe(200);
  expect(l.json.lines).toHaveLength(1);
  expect(l.json.lines[0]).toContain("hello admin");

  const q = await request(app, "/admin/api/quit", { method: "POST" }, LOCAL);
  expect(q.json).toEqual({ ok: true });
  expect(deps.quitCalls()).toBe(0);
  await Bun.sleep(80);
  expect(deps.quitCalls()).toBe(1);
});

test("GET / redirects to /admin", async () => {
  const app = buildApp(makeDeps());
  const res = await app.request("/", undefined, LOCAL);
  expect(res.status).toBe(302);
  expect(res.headers.get("Location")).toBe("/admin");
});

test("setup/done latches: nothing sets it back", async () => {
  const deps = makeDeps();
  spyOn(deps.scanner, "scan").mockImplementation(() => idleStatus(deps.scanner));
  const app = buildApp(deps);
  const status = async () => (await request(app, "/admin/api/status", undefined, LOCAL)).json;
  expect((await status()).setupDone).toBe(false);
  expect((await status()).platform).toBe(process.platform);

  const remote = await request(app, "/admin/api/setup/done", { method: "POST" }, { remoteAddr: "192.168.1.20" });
  expect(remote.status).toBe(403);
  expect((await status()).setupDone).toBe(false);

  const done = await request(app, "/admin/api/setup/done", { method: "POST" }, LOCAL);
  expect(done.status).toBe(200);
  expect(done.json).toEqual({ ok: true });
  expect((await status()).setupDone).toBe(true);
  expect((await request(app, "/admin/api/setup/done", { method: "POST" }, LOCAL)).status).toBe(200);
  expect((await status()).setupDone).toBe(true);

  const put = await request(app, "/admin/api/config", json("PUT", { setupDone: false, libraries: [] }), LOCAL);
  expect(put.status).toBe(200);
  expect(deps.config().libraries).toEqual([]);
  expect((await status()).setupDone).toBe(true);
  expect((await request(app, "/admin/api/config", undefined, LOCAL)).json.setupDone).toBe(true);

  expect((await request(app, "/admin/api/pairing/reset", { method: "POST" }, LOCAL)).status).toBe(200);
  expect((await status()).setupDone).toBe(true);
});

test("status says whether a TV has paired and when it was last seen", async () => {
  const deps = makeDeps();
  const app = buildApp(deps);
  const status = async () => (await request(app, "/admin/api/status", undefined, LOCAL)).json;
  expect(await status()).toMatchObject({ tvPaired: false, tvLastSeenAt: null });

  const pair = await request(app, "/api/pair", { ...json("POST", { pin: "123456" }), headers: { "Content-Type": "application/json", Authorization: "" } });
  expect(pair.status).toBe(200);
  expect(await status()).toMatchObject({ tvPaired: true, tvLastSeenAt: null });
  expect((await request(app, "/api/home")).status).toBe(200);
  expect(await status()).toMatchObject({ tvPaired: true, tvLastSeenAt: 1_700_000_000_000 });

  expect((await request(app, "/admin/api/pairing/reset", { method: "POST" }, LOCAL)).status).toBe(200);
  expect(await status()).toMatchObject({ tvPaired: false, tvLastSeenAt: null });
});

test("tmdb/check checks the given key, or the stored one for the mask, and saves nothing", async () => {
  const deps = makeDeps();
  const app = buildApp(deps);
  const check = spyOn(deps.tmdb, "checkKey").mockResolvedValue("rejected");
  const post = (body: unknown) => request(app, "/admin/api/tmdb/check", json("POST", body), LOCAL);
  const before = deps.config();

  // no stored key yet: the mask has nothing to stand for
  expect((await post({ key: MASK })).status).toBe(400);
  for (const body of [{}, { key: "" }, { key: 5 }]) {
    const bad = await post(body);
    expect([JSON.stringify(body), bad.status]).toEqual([JSON.stringify(body), 400]);
  }
  expect((await post({ key: "" })).json).toEqual({ error: "key is required" });
  expect(check).not.toHaveBeenCalled();

  const r = await post({ key: "new" });
  expect(r.status).toBe(200);
  expect(r.json).toEqual({ result: "rejected" });
  expect(check).toHaveBeenLastCalledWith("new");
  expect(deps.config()).toBe(before);

  deps.saveConfig({ ...deps.config(), tmdbApiKey: "k" });
  const stored = deps.config();
  check.mockResolvedValue("ok");
  expect((await post({ key: MASK })).json).toEqual({ result: "ok" });
  expect(check).toHaveBeenLastCalledWith("k");
  expect(deps.config()).toBe(stored);

  const remote = await request(app, "/admin/api/tmdb/check", json("POST", { key: "x" }), { remoteAddr: "192.168.1.20" });
  expect(remote.status).toBe(403);
});

test("folders lists a folder for the browser and answers 400 with a readable reason", async () => {
  const app = buildApp(makeDeps());
  const root = tmpDir();
  mkdirSync(join(root, "Movies"));
  mkdirSync(join(root, "TV"));
  const q = (path: string) => "/admin/api/folders?path=" + encodeURIComponent(path);

  const ok = await request(app, q(root), undefined, LOCAL);
  expect(ok.status).toBe(200);
  expect(ok.json.path).toBe(root);
  expect(ok.json.folders).toEqual([
    { name: "Movies", path: join(root, "Movies") },
    { name: "TV", path: join(root, "TV") },
  ]);

  const missing = await request(app, q(join(root, "nope")), undefined, LOCAL);
  expect(missing.status).toBe(400);
  expect(missing.json.error).toEndWith("can't be found");

  const start = await request(app, "/admin/api/folders", undefined, LOCAL);
  expect(start.status).toBe(200);
  expect(start.json.path).toBeNull();
  expect(start.json.folders.length).toBeGreaterThan(0);

  expect((await request(app, q(root), undefined, { remoteAddr: "192.168.1.20" })).status).toBe(403);
});

const ADMIN_DIR = join(import.meta.dir, "../../src/http/admin");
const PLACEHOLDERS = ["/*ADMIN_CSS*/", "/*ADMIN_LOGIC*/", "/*ADMIN_JS*/"];

test("GET /admin serves the admin page as one document", async () => {
  const app = buildApp(makeDeps());
  const res = await app.request("/admin", undefined, LOCAL);
  expect(res.status).toBe(200);
  expect(res.headers.get("Content-Type")).toContain("text/html");
  const body = await res.text();
  expect(body).toContain("Pixel Pantry");
  expect(body).toContain("PantryLogic");
  for (const p of PLACEHOLDERS) expect(body).not.toContain(p);
  expect(body).not.toContain("<link");
  expect(body).not.toMatch(/<script[^>]*\ssrc=/i);
  expect((await app.request("/admin", undefined, { remoteAddr: "192.168.1.20" })).status).toBe(403);
});

test("/admin/new is gone", async () => {
  const app = buildApp(makeDeps());
  expect((await app.request("/admin/new", undefined, LOCAL)).status).toBe(404);
});

test("the page's script never builds markup from text or opens browser dialogs", () => {
  const read = (name: string) => readFileSync(join(ADMIN_DIR, name), "utf8");
  for (const name of ["admin.js", "logic.js"]) {
    const src = read(name);
    for (const banned of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "alert(", "confirm(", "prompt("]) {
      expect([name, banned, src.includes(banned)]).toEqual([name, banned, false]);
    }
  }
  // inlined into <style> / <script>: a closing tag inside would end the element early
  for (const name of ["admin.css", "logic.js", "admin.js"]) {
    expect([name, /<\/(script|style)/i.test(read(name))]).toEqual([name, false]);
  }
});

test("status names the TV app this build carries", async () => {
  const tvApp = { versionCode: 47, versionName: "0.1.47", size: 1, sha256: "0".repeat(64), blob: new Blob(["x"]) };
  const status = async (deps = makeDeps()) => (await request(buildApp(deps), "/admin/api/status", undefined, LOCAL)).json;
  expect((await status(makeDeps({ tvApp }))).tvAppVersion).toBe("0.1.47");
  expect((await status()).tvAppVersion).toBeNull();
});

test("saving the config does not undo a pairing that lands while the body is still arriving", async () => {
  const deps = makeDeps();
  const app = buildApp(deps);
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      // the TV pairs while the browser is still sending
      const cfg = deps.config();
      deps.saveConfig({ ...cfg, auth: { ...cfg.auth, pairedAt: 5 } });
      controller.enqueue(new TextEncoder().encode(JSON.stringify({ port: 9000 })));
      controller.close();
    },
  });
  const init = { method: "PUT", headers: { "Content-Type": "application/json" }, body, duplex: "half" };
  const res = await app.request("/admin/api/config", init as RequestInit, LOCAL);
  expect(res.status).toBe(200);
  expect(deps.config().port).toBe(9000);
  expect(deps.config().auth.pairedAt).toBe(5);
});

test("keepAwake is read, saved and validated through the admin config API; other saves keep it", async () => {
  const deps = makeDeps();
  spyOn(deps.scanner, "scan").mockImplementation(() => idleStatus(deps.scanner));
  const app = buildApp(deps);
  expect((await request(app, "/admin/api/config", undefined, LOCAL)).json.keepAwake).toBe(true);
  expect((await request(app, "/admin/api/config", json("PUT", { keepAwake: false }), LOCAL)).status).toBe(200);
  expect(deps.config().keepAwake).toBe(false);
  expect((await request(app, "/admin/api/config", undefined, LOCAL)).json.keepAwake).toBe(false);
  expect((await request(app, "/admin/api/config", json("PUT", { port: 9001 }), LOCAL)).status).toBe(200);
  expect(deps.config().keepAwake).toBe(false);
  const bad = await request(app, "/admin/api/config", json("PUT", { keepAwake: "yes" }), LOCAL);
  expect([bad.status, bad.json]).toEqual([400, { error: "keepAwake must be a boolean" }]);
  expect(deps.config().keepAwake).toBe(false);
});

const fakeKeepAwake = (holding: boolean) => ({ activity() {}, streamOpened: () => () => {}, holding: () => holding });

test("status says whether keep-awake exists on this platform", async () => {
  const status = async (deps: ReturnType<typeof makeDeps>) =>
    (await request(buildApp(deps), "/admin/api/status", undefined, LOCAL)).json;
  expect((await status(makeDeps())).keepAwakeSupported).toBe(false);
  expect((await status(makeDeps({ keepAwake: fakeKeepAwake(false) }))).keepAwakeSupported).toBe(true);
});

test("status says whether the computer is being held awake", async () => {
  const status = async (deps: ReturnType<typeof makeDeps>) =>
    (await request(buildApp(deps), "/admin/api/status", undefined, LOCAL)).json;
  expect(await status(makeDeps({ keepAwake: fakeKeepAwake(true) }))).toMatchObject({ keepAwakeSupported: true, keepAwakeHolding: true });
  expect(await status(makeDeps({ keepAwake: fakeKeepAwake(false) }))).toMatchObject({ keepAwakeSupported: true, keepAwakeHolding: false });
  expect(await status(makeDeps())).toMatchObject({ keepAwakeSupported: false, keepAwakeHolding: false });
});

/** A matched show with files from season 2 episode 1 on, and TMDB's list of season 2 (`aired[i]` is episode i + 1's air date). */
function seedMissing(deps: ReturnType<typeof makeDeps>, title: string, have: number[], aired: string[], category: "tv" | "anime" = "tv") {
  const { showId } = seedShow(deps.repo, { title, category, seasons: [[], have] });
  deps.repo.updateShowMeta(showId, { tmdb_id: 1000 + showId });
  deps.repo.replaceTmdbEpisodes(showId, 2, aired.map((air_date, i) => ({ episode: i + 1, title: `E${i + 1}`, air_date })));
  return showId;
}

test("the missing report lists shows by newest missing air date, with counts and ranges", async () => {
  const deps = makeDeps();
  const app = buildApp(deps);
  const a = seedMissing(deps, "Severance", [1, 2, 3, 4], ["2022-01-01", "2022-01-08", "2022-01-15", "2022-01-22", "2022-02-01", "2022-02-08", "2022-02-15", "2022-02-22"]);
  const b = seedMissing(deps, "Frieren", [1, 2, 3], ["2022-01-01", "2022-01-08", "2022-01-15", "2022-03-01"]);
  seedMissing(deps, "Complete", [1, 2], ["2022-01-01", "2022-01-08"]);
  const ignored = seedMissing(deps, "Abandoned", [1], ["2022-01-01", "2022-04-01"]);
  deps.repo.setShowMissingIgnored(ignored, true);
  const r = await request(app, "/admin/api/missing", undefined, LOCAL);
  expect(r.status).toBe(200);
  expect(r.json).toEqual({
    state: "idle",
    checkedAt: null,
    error: null,
    shows: [
      { id: b, title: "Frieren", category: "tv", count: 1, ranges: ["S02E04"], newestAirDate: "2022-03-01" },
      { id: a, title: "Severance", category: "tv", count: 4, ranges: ["S02E05–E08"], newestAirDate: "2022-02-22" },
    ],
    ignored: [{ id: ignored, title: "Abandoned" }],
  });
});

test("ignoring a show moves it under ignored and back", async () => {
  const deps = makeDeps();
  const app = buildApp(deps);
  const id = seedMissing(deps, "Severance", [1], ["2022-01-01", "2022-01-08"]);
  const put = (body: unknown, path = `/admin/api/missing/shows/${id}`) => request(app, path, json("PUT", body), LOCAL);
  expect((await put({ ignored: true })).json).toEqual({ ok: true });
  let r = (await request(app, "/admin/api/missing", undefined, LOCAL)).json;
  expect([r.shows, r.ignored]).toEqual([[], [{ id, title: "Severance" }]]);
  expect((await put({ ignored: false })).json).toEqual({ ok: true });
  r = (await request(app, "/admin/api/missing", undefined, LOCAL)).json;
  expect([r.shows.map((s: any) => s.id), r.ignored]).toEqual([[id], []]);
  expect((await put({ ignored: "yes" })).status).toBe(400);
  expect((await put({})).status).toBe(400);
  expect((await put({ ignored: true }, "/admin/api/missing/shows/999")).status).toBe(404);
});

test("check now starts a forced check without waiting for it", async () => {
  const deps = makeDeps();
  const app = buildApp(deps);
  const id = seedMissing(deps, "Severance", [1], ["2022-01-01", "2022-01-08"]);
  deps.fakeTmdb.tvDetailsById[1000 + id] = {
    id: 1000 + id, name: "Severance", first_air_date: "2022-01-01", overview: "", poster_path: null, backdrop_path: null,
    vote_average: 7, genres: [], status: "Returning Series", seasons: [{ season_number: 2, name: "S2", episode_count: 2, poster_path: null }],
  };
  deps.fakeTmdb.seasonsByIdAndNumber[`${1000 + id}:2`] = {
    season_number: 2, name: "S2", poster_path: null,
    episodes: [1, 2].map((n) => ({ id: n, episode_number: n, name: `E${n}`, overview: "", still_path: null, air_date: "2022-01-01", runtime: null })),
  };
  // TMDB answers only when the test lets it, so the run is still going when the report is read
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const answer = deps.fakeTmdb.tvDetails.bind(deps.fakeTmdb);
  deps.fakeTmdb.tvDetails = async (tmdbId: number) => (await gate, answer(tmdbId));
  const before = deps.fakeTmdb.calls.tvDetails;
  const r = await request(app, "/admin/api/missing/check", { method: "POST" }, LOCAL);
  expect([r.status, r.json]).toEqual([202, { started: true }]);
  expect((await request(app, "/admin/api/missing", undefined, LOCAL)).json.state).toBe("checking");
  release();
  await deps.missing.check();
  expect(deps.fakeTmdb.calls.tvDetails).toBeGreaterThan(before);
  const after = (await request(app, "/admin/api/missing", undefined, LOCAL)).json;
  expect(after.state).toBe("idle");
  expect(after.checkedAt).toBe(deps.now());
});

test("a failed check shows its error and keeps the list from before", async () => {
  const deps = makeDeps();
  const app = buildApp(deps);
  seedMissing(deps, "Severance", [1], ["2022-01-01", "2022-01-08"]);
  const before = (await request(app, "/admin/api/missing", undefined, LOCAL)).json.shows;
  expect(before).toHaveLength(1);
  deps.fakeTmdb.tvDetails = async () => {
    throw new Error("TMDB 503: unavailable");
  };
  await request(app, "/admin/api/missing/check", { method: "POST" }, LOCAL);
  await deps.missing.check();
  const r = (await request(app, "/admin/api/missing", undefined, LOCAL)).json;
  expect(r.error).toBe("TMDB 503: unavailable");
  expect(r.shows).toEqual(before);
});

/** Marks every episode of the show watched and deletes the show from the PC through the route. */
async function watchAndDelete(deps: ReturnType<typeof makeDeps>, app: ReturnType<typeof buildApp>, showId: number) {
  deps.db.run("INSERT OR IGNORE INTO playback(item_id, watched) SELECT id, 1 FROM items WHERE show_id = ?", [showId]);
  deps.scanner.scan = () => idleStatus(deps.scanner);
  expect((await request(app, `/api/shows/${showId}`, { method: "DELETE" })).status).toBe(200);
  expect(deps.repo.getShow(showId)!.deleted_at).not.toBeNull();
}

const SEASON_2_AIRED = ["2022-01-01", "2022-01-08", "2022-01-15", "2022-01-22", "2022-01-29", "2022-02-05"];

test("a show whose watched episodes were all deleted is listed with what aired since, and is checked", async () => {
  const deps = makeDeps();
  const app = buildApp(deps);
  const id = seedMissing(deps, "Severance", [1, 2, 3, 4, 5], SEASON_2_AIRED);
  await watchAndDelete(deps, app, id);
  const r = (await request(app, "/admin/api/missing", undefined, LOCAL)).json;
  expect(r.shows).toEqual([
    { id, title: "Severance", category: "tv", count: 1, ranges: ["S02E06"], newestAirDate: "2022-02-05" },
  ]);
  deps.fakeTmdb.tvDetailsById[1000 + id] = {
    id: 1000 + id, name: "Severance", first_air_date: "2022-01-01", overview: "", poster_path: null, backdrop_path: null,
    vote_average: 7, genres: [], status: "Returning Series", seasons: [{ season_number: 2, name: "S2", episode_count: 7, poster_path: null }],
  };
  deps.fakeTmdb.seasonsByIdAndNumber[`${1000 + id}:2`] = {
    season_number: 2, name: "S2", poster_path: null,
    episodes: [...SEASON_2_AIRED, "2022-02-12"].map((air_date, i) => ({
      id: i, episode_number: i + 1, name: `E${i + 1}`, overview: "", still_path: null, air_date, runtime: null,
    })),
  };
  await deps.missing.check({ force: true });
  expect(deps.fakeTmdb.calls.tvDetails).toBe(1);
  const after = (await request(app, "/admin/api/missing", undefined, LOCAL)).json;
  expect(after.shows.map((s: any) => [s.title, s.ranges])).toEqual([["Severance", ["S02E06–E07"]]]);
});

test("a show deleted without anything watched is not listed", async () => {
  const deps = makeDeps();
  const app = buildApp(deps);
  const id = seedMissing(deps, "Dropped", [1, 2], SEASON_2_AIRED);
  deps.scanner.scan = () => idleStatus(deps.scanner);
  expect((await request(app, `/api/shows/${id}`, { method: "DELETE" })).status).toBe(200);
  expect(deps.repo.getShow(id)!.deleted_at).not.toBeNull();
  let r = (await request(app, "/admin/api/missing", undefined, LOCAL)).json;
  expect([r.shows, r.ignored]).toEqual([[], []]);
  // nor under "Ignored shows"
  deps.repo.setShowMissingIgnored(id, true);
  r = (await request(app, "/admin/api/missing", undefined, LOCAL)).json;
  expect(r.ignored).toEqual([]);
  expect((await request(app, `/admin/api/missing/shows/${id}`, json("PUT", { ignored: true }), LOCAL)).status).toBe(404);
});

test("a merged duplicate is not listed; the show it was merged into is listed once", async () => {
  const deps = makeDeps();
  const app = buildApp(deps);
  const id = seedMissing(deps, "Severance", [1, 2], SEASON_2_AIRED);
  const { showId: alias } = seedShow(deps.repo, { title: "Severance 2022", category: "tv", seasons: [[], [1, 2]] });
  deps.repo.updateShowMeta(alias, { tmdb_id: 1000 + id });
  deps.repo.replaceTmdbEpisodes(alias, 2, SEASON_2_AIRED.map((air_date, i) => ({ episode: i + 1, title: null, air_date })));
  // both watched before the merge, so the duplicate keeps watched items of its own
  for (const show of [id, alias]) {
    deps.db.run("INSERT INTO playback(item_id, watched) SELECT id, 1 FROM items WHERE show_id = ?", [show]);
  }
  deps.repo.mergeShowInto(alias, id, deps.now());
  await watchAndDelete(deps, app, id);
  const r = (await request(app, "/admin/api/missing", undefined, LOCAL)).json;
  expect(r.shows.map((s: any) => [s.id, s.ranges])).toEqual([[id, ["S02E03–E06"]]]);
  deps.repo.setShowMissingIgnored(id, true);
  deps.repo.setShowMissingIgnored(alias, true);
  const ignored = (await request(app, "/admin/api/missing", undefined, LOCAL)).json.ignored;
  expect(ignored).toEqual([{ id, title: "Severance" }]);
  expect((await request(app, `/admin/api/missing/shows/${alias}`, json("PUT", { ignored: false }), LOCAL)).status).toBe(404);
});

test("Ignore and Watch again work on a show whose watched episodes were all deleted", async () => {
  const deps = makeDeps();
  const app = buildApp(deps);
  const id = seedMissing(deps, "Severance", [1, 2], SEASON_2_AIRED);
  await watchAndDelete(deps, app, id);
  const put = (ignored: boolean) => request(app, `/admin/api/missing/shows/${id}`, json("PUT", { ignored }), LOCAL);
  expect((await put(true)).json).toEqual({ ok: true });
  let r = (await request(app, "/admin/api/missing", undefined, LOCAL)).json;
  expect([r.shows, r.ignored]).toEqual([[], [{ id, title: "Severance" }]]);
  expect((await put(false)).json).toEqual({ ok: true });
  r = (await request(app, "/admin/api/missing", undefined, LOCAL)).json;
  expect([r.shows.map((s: any) => s.id), r.ignored]).toEqual([[id], []]);
});

test("the missing routes are for the local computer only", async () => {
  const app = buildApp(makeDeps());
  const remote = { remoteAddr: "192.168.1.20" };
  expect((await request(app, "/admin/api/missing", undefined, remote)).status).toBe(403);
  expect((await request(app, "/admin/api/missing/check", { method: "POST" }, remote)).status).toBe(403);
  expect((await request(app, "/admin/api/missing/shows/1", json("PUT", { ignored: true }), remote)).status).toBe(403);
});

test("a film matched by hand through the route ends with the new film's collection, or none", async () => {
  const deps = makeDeps();
  const film = (id: number, title: string, date: string, collection?: { id: number; name: string }) => ({
    id, title, release_date: date, overview: "", poster_path: null, backdrop_path: null, vote_average: 7, genres: [], runtime: 100,
    belongs_to_collection: collection ? { ...collection, poster_path: null, backdrop_path: null } : null,
  });
  deps.fakeTmdb.movieSearchResults = [{ id: 1, title: "Heat", originalTitle: null, year: 1995, popularity: 1, posterPath: null }];
  deps.fakeTmdb.movieDetailsById[1] = film(1, "Heat", "1995-12-15", { id: 77, name: "Heat Collection" });
  deps.fakeTmdb.movieDetailsById[2] = film(2, "Other", "2001-01-01", { id: 88, name: "Other Collection" });
  deps.fakeTmdb.movieDetailsById[3] = film(3, "Loner", "2003-03-03");
  touch(join(deps.mediaRoot, "movies/Heat (1995)/Heat (1995).mkv"), 10);
  await deps.scanner.scan();
  const id = deps.repo.getMovieByKey("movies:heat:1995")!.id;
  expect(deps.repo.getItem(id)).toMatchObject({ collection_id: 77, release_date: "1995-12-15" });

  const app = buildApp(deps);
  for (const [tmdbId, collection, date] of [[2, 88, "2001-01-01"], [3, null, "2003-03-03"]] as const) {
    const r = await request(app, "/admin/api/match", json("POST", { type: "movie", id, tmdbId }), LOCAL);
    expect(r.status).toBe(202);
    await deps.scanner.scan(); // joins or follows the scan the route started
    expect(deps.repo.getItem(id)).toMatchObject({ tmdb_id: tmdbId, collection_id: collection, release_date: date });
    expect(deps.repo.getItem(id)!.collection_checked_at).not.toBeNull();
  }
});
