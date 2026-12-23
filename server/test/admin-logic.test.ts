import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The admin page's rules: a plain browser script, evaluated here without a browser. */
const L = new Function(readFileSync(join(import.meta.dir, "../src/http/admin/logic.js"), "utf8") + "\nreturn PantryLogic;")();

const S = 1000;
const MIN = 60 * S;
const H = 60 * MIN;
const NOW = 1_700_000_000_000;

/** A status with nothing wrong. */
const healthy = (over: Record<string, unknown> = {}) => ({
  setupDone: true,
  libraries: [{ id: "lib-1", path: "D:\\TV", category: "tv", found: true }],
  scan: { state: "idle", phase: "done", filesSeen: 0, filesProcessed: 0, finishedAt: NOW },
  lastScanError: null,
  tmdbConfigured: true,
  opensubtitlesConfigured: true,
  tvPaired: true,
  ...over,
});

test("relativeTime says how long ago in plain words", () => {
  const ago = (ms: number) => L.relativeTime(NOW - ms, NOW);
  expect(L.relativeTime(null, NOW)).toBe("never");
  expect(ago(0)).toBe("just now");
  expect(ago(59 * S)).toBe("just now");
  expect(ago(60 * S)).toBe("1 minute ago");
  expect(ago(119 * S)).toBe("1 minute ago");
  expect(ago(59 * MIN)).toBe("59 minutes ago");
  expect(ago(60 * MIN)).toBe("1 hour ago");
  expect(ago(23 * H)).toBe("23 hours ago");
  expect(ago(24 * H)).toBe("yesterday");
  expect(ago(47 * H)).toBe("yesterday");
  expect(ago(48 * H)).toBe("2 days ago");
  expect(ago(240 * H)).toBe("10 days ago");
  expect(L.relativeTime(NOW + 5 * MIN, NOW)).toBe("just now");
});

test("phaseName gives each scan phase a plain name", () => {
  expect(L.phaseName("walking")).toBe("Looking for files");
  expect(L.phaseName("probing")).toBe("Reading files");
  expect(L.phaseName("matching")).toBe("Finding posters");
  expect(L.phaseName("done")).toBe("");
  expect(L.phaseName(undefined)).toBe("");
});

test("statusLine is down without a status, busy during a scan, otherwise ok", () => {
  expect(L.statusLine(null)).toEqual({ tone: "down", text: "Can't reach the server" });
  expect(L.statusLine(healthy({ scan: { state: "scanning", phase: "probing" } }))).toEqual({
    tone: "busy",
    text: "Checking for new files…",
  });
  expect(L.statusLine(healthy())).toEqual({ tone: "ok", text: "Running" });
});

test("setupSteps reads the four steps from the status", () => {
  expect(L.setupSteps(healthy())).toEqual({ folders: true, posters: true, tv: true, subtitles: true });
  expect(
    L.setupSteps(healthy({ libraries: [], tmdbConfigured: false, tvPaired: false, opensubtitlesConfigured: false })),
  ).toEqual({ folders: false, posters: false, tv: false, subtitles: false });
});

test("openStep is the first unfinished of the three needed steps, then subtitles", () => {
  const steps = (folders: boolean, posters: boolean, tv: boolean, subtitles = false) => ({ folders, posters, tv, subtitles });
  expect(L.openStep(steps(false, false, false))).toBe("folders");
  expect(L.openStep(steps(true, false, false))).toBe("posters");
  expect(L.openStep(steps(true, true, false))).toBe("tv");
  expect(L.openStep(steps(false, true, true))).toBe("folders");
  expect(L.openStep(steps(true, true, true))).toBe("subtitles");
  expect(L.openStep(steps(true, true, true, true))).toBe("subtitles");
});

test("landingView is setup until setup is done, whatever else is missing", () => {
  expect(L.landingView(healthy({ setupDone: false }))).toBe("setup");
  expect(L.landingView(healthy())).toBe("home");
  // a new TV code or a removed folder after setup does not bring setup back
  expect(L.landingView(healthy({ libraries: [], tvPaired: false }))).toBe("home");
});

test("problems lists what needs the owner, in a fixed order, and nothing when all is well", () => {
  expect(L.problems(healthy())).toEqual([]);
  // without folders the scan's own complaint ("No library folders set") says nothing the first card does not
  expect(L.problems(healthy({ libraries: [], tmdbConfigured: false, tvPaired: false, lastScanError: "No library folders set" }))).toEqual([
    { kind: "no-folders", text: "No library folders yet.", view: "folders" },
    { kind: "no-posters", text: "Posters and descriptions are not set up.", view: "services" },
    { kind: "no-tv", text: "No TV is connected yet.", view: null },
  ]);
  expect(L.problems(healthy({ lastScanError: "EPERM: D:\\TV" }))).toEqual([
    { kind: "scan-error", text: "The last check for new files failed: EPERM: D:\\TV", view: "help" },
  ]);
  const libraries = [
    { id: "a", path: "D:\\TV", category: "tv", found: true },
    { id: "b", path: "E:\\Movies", category: "movies", found: false },
    { id: "c", path: "F:\\Anime", category: "anime", found: false },
  ];
  const all = L.problems(healthy({ libraries, tmdbConfigured: false, tvPaired: false, lastScanError: "boom" }));
  expect(all.map((p: { kind: string }) => p.kind)).toEqual(["folder-missing", "folder-missing", "scan-error", "no-posters", "no-tv"]);
  expect(all[0]).toEqual({ kind: "folder-missing", text: "E:\\Movies can't be found. Is the drive plugged in?", view: "folders" });
  expect(all[1].text).toBe("F:\\Anime can't be found. Is the drive plugged in?");
});

test("posterUrl builds a TMDB image address only from a plain poster path", () => {
  expect(L.posterUrl("/abc_DEF-123.jpg")).toBe("https://image.tmdb.org/t/p/w185/abc_DEF-123.jpg");
  expect(L.posterUrl("/x.png")).toBe("https://image.tmdb.org/t/p/w185/x.png");
  for (const bad of ['/a.jpg" onerror="x', "//evil.example/a.jpg", "/a/../b.jpg", "/a.svg", "a.jpg", null, undefined, "", 5]) {
    expect([bad, L.posterUrl(bad)]).toEqual([bad, null]);
  }
});

test("autostartLabel and pathExample follow the platform, Windows wording by default", () => {
  expect(L.autostartLabel("darwin")).toBe("Start at login");
  expect(L.autostartLabel("win32")).toBe("Start with Windows");
  expect(L.autostartLabel(undefined)).toBe("Start with Windows");
  expect(L.pathExample("darwin")).toBe("/Users/you/Movies");
  expect(L.pathExample("linux")).toBe("/home/you/media");
  expect(L.pathExample("win32")).toBe("D:\\Media\\TV");
  expect(L.pathExample(undefined)).toBe("D:\\Media\\TV");
});

test("logLevel reads the level word of a log line", () => {
  expect(L.logLevel("2026-12-18T10:00:00.000Z ERROR scan failed")).toBe("error");
  expect(L.logLevel("2026-12-18T10:00:00.000Z WARN watcher error")).toBe("warn");
  expect(L.logLevel("2026-12-18T10:00:00.000Z INFO TV paired")).toBe("info");
  expect(L.logLevel("2026-12-18T10:00:00.000Z INFO an ERROR in the message")).toBe("info");
  expect(L.logLevel("")).toBe("info");
});

test("secretChanged is false for an empty field and for the mask", () => {
  expect(L.secretChanged("")).toBe(false);
  expect(L.secretChanged("••••")).toBe(false);
  expect(L.secretChanged("new-key")).toBe(true);
});

test("pathCrumbs splits a folder path into the steps that lead to it", () => {
  expect(L.pathCrumbs("C:\\Media\\TV")).toEqual([
    { name: "C:", path: "C:\\" },
    { name: "Media", path: "C:\\Media" },
    { name: "TV", path: "C:\\Media\\TV" },
  ]);
  expect(L.pathCrumbs("C:\\")).toEqual([{ name: "C:", path: "C:\\" }]);
  expect(L.pathCrumbs("/Users/you/Movies")).toEqual([
    { name: "/", path: "/" },
    { name: "Users", path: "/Users" },
    { name: "you", path: "/Users/you" },
    { name: "Movies", path: "/Users/you/Movies" },
  ]);
  expect(L.pathCrumbs("/")).toEqual([{ name: "/", path: "/" }]);
  // a network share is one step: the server and the share cannot be opened apart
  expect(L.pathCrumbs("\\\\nas\\media\\tv")).toEqual([
    { name: "\\\\nas\\media", path: "\\\\nas\\media\\" },
    { name: "tv", path: "\\\\nas\\media\\tv" },
  ]);
  expect(L.pathCrumbs("\\\\nas\\media\\")).toEqual([{ name: "\\\\nas\\media", path: "\\\\nas\\media\\" }]);
  expect(L.pathCrumbs("")).toEqual([]);
});

test("folderName is the last step of a path", () => {
  expect(L.folderName("C:\\Media\\TV")).toBe("TV");
  expect(L.folderName("C:\\")).toBe("C:");
  expect(L.folderName("/Users/you/Tom & <b>Jerry<b>")).toBe("Tom & <b>Jerry<b>");
  expect(L.folderName("/")).toBe("/");
});

test("cleanPath trims a pasted path and drops one pair of quotes around it", () => {
  expect(L.cleanPath('  "D:\\October Movies"  ')).toBe("D:\\October Movies");
  expect(L.cleanPath("'/Users/you/My Films'")).toBe("/Users/you/My Films");
  expect(L.cleanPath(" /plain/path ")).toBe("/plain/path");
  expect(L.cleanPath('"unbalanced')).toBe('"unbalanced');
  expect(L.cleanPath("")).toBe("");
});

test("setupSummary says in one line what a finished setup step did", () => {
  const two = healthy({
    libraries: [
      { id: "lib-1", path: "D:\\TV", category: "tv", found: true },
      { id: "lib-2", path: "D:\\Movies", category: "movies", found: true },
    ],
    counts: { tv: 42, anime: 1, movies: 1 },
  });
  expect(L.setupSummary("folders", two)).toBe("2 folders. Found 42 TV shows, 1 anime and 1 movie.");
  expect(L.setupSummary("folders", healthy({ counts: { tv: 1, anime: 0, movies: 128 } }))).toBe(
    "1 folder. Found 1 TV show, 0 anime and 128 movies.",
  );
  // while the folders are still being read the counts would be wrong, so they are not shown
  const busy = { state: "scanning", phase: "walking", filesSeen: 3, filesProcessed: 0, finishedAt: null };
  expect(L.setupSummary("folders", healthy({ scan: busy, counts: { tv: 0, anime: 0, movies: 0 } }))).toBe(
    "1 folder. Looking through it now…",
  );
  expect(L.setupSummary("folders", { ...two, scan: busy })).toBe("2 folders. Looking through them now…");
  expect(L.setupSummary("posters", two)).toBe("Connected to TMDB");
  expect(L.setupSummary("tv", two)).toBe("A TV is connected");
  expect(L.setupSummary("subtitles", two)).toBe("Subtitle search is on");
});

test("secretUpdate says what a secret field sends: nothing, a new value, or empty to remove a stored one", () => {
  expect(L.secretUpdate(L.MASK, true)).toBeUndefined();
  expect(L.secretUpdate("new-key", true)).toBe("new-key");
  expect(L.secretUpdate("new-key", false)).toBe("new-key");
  // "Change" was pressed on a stored secret and the field left empty: the owner wants it gone
  expect(L.secretUpdate("", true)).toBe("");
  expect(L.secretUpdate("", false)).toBeUndefined();
});

test("homeHeadline never says all is well while the server cannot be reached", () => {
  expect(L.homeHeadline(healthy(), true)).toBe("Everything's running");
  expect(L.homeHeadline(healthy(), false)).toBe("Can't reach the server");
  const busy = { state: "scanning", phase: "walking", filesSeen: 3, filesProcessed: 0, finishedAt: null };
  expect(L.homeHeadline(healthy({ scan: busy }), true)).toBe("Checking for new files…");
  expect(L.homeHeadline(healthy({ scan: busy }), false)).toBe("Can't reach the server");
  expect(L.homeHeadline(healthy({ tvPaired: false }), true)).toBe("Pixel Pantry needs a look");
});

test("reviewList holds only titles the scanner tried and could not place, or was unsure about", () => {
  const entry = (id: number, error: string | null, lowConfidence = false) => ({ id, parsedTitle: "T" + id, error, lowConfidence });
  const unmatched = {
    shows: [entry(1, "No TMDB match"), entry(2, null), entry(3, "Low-confidence match: T3", true)],
    movies: [entry(5, "No TMDB match"), entry(6, null)],
  };
  expect(L.reviewList(unmatched, healthy()).map((e: { type: string; id: number }) => e.type + e.id)).toEqual([
    "show1",
    "show3",
    "movie5",
  ]);
  // without a key nothing can be recognised: that is one thing to fix (a Home card), not a list of every title
  expect(L.reviewList(unmatched, healthy({ tmdbConfigured: false }))).toEqual([]);
  expect(L.reviewList(null, healthy())).toEqual([]);
});

test("scanEnded sees a check for new files that ended between two looks", () => {
  const idle = (finishedAt: number | null) => healthy({ scan: { state: "idle", phase: "done", filesSeen: 0, filesProcessed: 0, finishedAt } });
  const busy = healthy({ scan: { state: "scanning", phase: "walking", filesSeen: 3, filesProcessed: 0, finishedAt: NOW } });
  expect(L.scanEnded(busy, idle(NOW + S))).toBe(true);
  // a short one, started and finished while nobody looked
  expect(L.scanEnded(idle(NOW), idle(NOW + MIN))).toBe(true);
  expect(L.scanEnded(idle(NOW), idle(NOW))).toBe(false);
  expect(L.scanEnded(idle(NOW), busy)).toBe(false);
  expect(L.scanEnded(null, idle(NOW))).toBe(false);
  expect(L.scanEnded(idle(NOW), null)).toBe(false);
});

test("problems does not repeat a missing folder as a failed check, also once the folder is back", () => {
  const kinds = (status: unknown) => L.problems(status).map((p: { kind: string }) => p.kind);
  const gone = healthy({
    libraries: [{ id: "lib-1", path: "E:\\Movies", category: "movies", found: false }],
    lastScanError: "Library folder not found: E:\\Movies",
  });
  expect(kinds(gone)).toEqual(["folder-missing"]);
  // the drive is plugged in again and no check has run since: the old complaint is no longer true
  expect(kinds(healthy({ lastScanError: "Library folder not found: E:\\Movies" }))).toEqual([]);
  expect(kinds(healthy({ lastScanError: "No library folders set" }))).toEqual([]);
  expect(kinds(healthy({ lastScanError: "EPERM: D:\\TV" }))).toEqual(["scan-error"]);
});

test("newAddress is where the page will be after a port change, or null when the port is the page's own", () => {
  expect(L.newAddress(healthy({ port: 8800 }), "localhost", 8765)).toBe("http://localhost:8800/admin");
  expect(L.newAddress(healthy({ port: 8800 }), "127.0.0.1", 8765)).toBe("http://127.0.0.1:8800/admin");
  expect(L.newAddress(healthy({ port: 8765 }), "localhost", 8765)).toBeNull();
  expect(L.newAddress(null, "localhost", 8765)).toBeNull();
});

test("the missing episodes wording", () => {
  expect(L.missingCountLabel(1)).toBe("1 episode");
  expect(L.missingCountLabel(4)).toBe("4 episodes");
  expect(L.shortDate("2026-12-12")).toBe("12 Dec 2026");
  expect(L.shortDate("2026-01-05")).toBe("5 Jan 2026");
  expect(L.shortDate("soon")).toBe("soon");
  expect(L.shortDate("2026-13-40")).toBe("2026-13-40");
  expect(L.missingAiredLabel({ count: 1, newestAirDate: "2026-12-20" })).toBe("aired 20 Dec 2026");
  expect(L.missingAiredLabel({ count: 4, newestAirDate: "2026-12-12" })).toBe("newest aired 12 Dec 2026");
  expect(L.missingCopyText({ title: "Severance", ranges: ["S02E05–E08", "S03E01"] })).toBe("Severance S02E05-E08\nSeverance S03E01");
});
