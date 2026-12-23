import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { advertise } from "./discovery";
import { buildApp } from "./http/app";
import { applyAutostart } from "./autostart";
import type { Library } from "./config";
import { backendFor, KeepAwake } from "./keepAwake";
import { MISSING_TICK_MS } from "./library/missingChecker";
import { watchFolders } from "./library/watcher";
import { Logger } from "./log";
import { dataDir } from "./paths";
import { lanAddresses } from "./net";
import { buildDeps } from "./server";
import { startTray } from "./tray";
import { loadTvApp } from "./tvApp";

const dir = dataDir();
for (const d of [dir, join(dir, "images"), join(dir, "logs")]) mkdirSync(d, { recursive: true });
const log = new Logger(join(dir, "logs", "server.log"));

const logFatal = (kind: string) => (err: unknown) =>
  log.error(kind, err instanceof Error ? { error: err.message, stack: err.stack } : { error: String(err) });

let watcher: { close(): Promise<void> } | null = null;
const startWatcher = (libraries: Library[]) => {
  if (libraries.length === 0) return;
  watcher = watchFolders(
    libraries.map((l) => l.path),
    () => void deps.scanner.scan(),
    { onError: (err) => log.warn("watcher error", { error: err.message }) },
  );
};
const sameFolders = (a: Library[], b: Library[]) =>
  a.length === b.length && a.every((l, i) => l.id === b[i]!.id && l.path === b[i]!.path);

const tvApp = await loadTvApp({ embedded: Bun.embeddedFiles, envPath: process.env.PANTRY_TV_APK, log });
if (tvApp) log.info(`TV app in this build: ${tvApp.versionName}`);

const awakeBackend = backendFor(process.platform, process.pid, log);
log.info(awakeBackend ? "keep-awake: Windows idle timer reset" : "keep-awake: not available on this platform");
// reads the setting through `deps` lazily, like quit: nothing is evaluated before the first TV request
const keepAwake = awakeBackend
  ? new KeepAwake({ backend: awakeBackend, enabled: () => deps.config().keepAwake })
  : undefined;

const deps = buildDeps({
  dataDir: dir,
  log,
  tvApp,
  keepAwake,
  onConfigSaved: (prev, next) => {
    if (next.startWithWindows !== prev.startWithWindows) void applyAutostart(next.startWithWindows, log);
    // the switch takes effect at once: turned off, a hold is released now
    if (next.keepAwake !== prev.keepAwake) keepAwake?.refresh();
    if (sameFolders(prev.libraries, next.libraries)) return;
    const old = watcher;
    watcher = null;
    old?.close().catch((err) => log.warn("watcher close failed", { error: err instanceof Error ? err.message : String(err) }));
    startWatcher(next.libraries);
  },
  quit: () => void quit(),
});
const app = buildApp(deps);
const port = deps.config().port;

let server: ReturnType<typeof Bun.serve>;
try {
  // idleTimeout 0: a paused TV player keeps its stream connection open without sending anything
  server = Bun.serve({ port, hostname: "0.0.0.0", idleTimeout: 0, fetch: (req, srv) => app.fetch(req, { server: srv }) });
} catch (err) {
  if ((err as { code?: string }).code === "EADDRINUSE") {
    log.error(`Port ${port} already in use (is Pixel Pantry already running?)`);
    console.error(`Port ${port} already in use (is Pixel Pantry already running?)`);
    process.exit(1);
  }
  throw err;
}
// Belt and braces once serving: a stray async failure (e.g. a socket error) is logged, never fatal.
// Installed after Bun.serve so a startup failure other than a busy port still exits.
process.on("uncaughtException", logFatal("uncaught exception"));
process.on("unhandledRejection", logFatal("unhandled rejection"));
log.info(`Admin page: http://localhost:${port}/admin`);
for (const ip of lanAddresses()) log.info(`LAN: http://${ip}:${port}`);

const discovery = advertise(port, log);
startWatcher(deps.config().libraries);
const tray = startTray(port, log, { dataDir: dir });
// Re-applied at every start so the Run entry follows the exe when the folder is moved.
void applyAutostart(deps.config().startWithWindows, log);
void deps.scanner.scan();
// episode lists: after each scan, and hourly for shows that are due; the timer is no TV activity
deps.scanner.onFinished(() => void deps.missing.check());
setInterval(() => void deps.missing.check(), MISSING_TICK_MS).unref();

let quitting = false;
async function quit(): Promise<void> {
  if (quitting) return;
  quitting = true;
  // first: whatever happens below, the computer may sleep again
  keepAwake?.stop();
  log.info("shutting down");
  try {
    await Promise.race([watcher?.close().catch(() => {}), Bun.sleep(1000)]);
    await Promise.race([discovery.stop(), Bun.sleep(1000)]);
    tray?.stop();
    server.stop(true);
    deps.db.close();
  } catch (err) {
    logFatal("shutdown failed")(err);
  } finally {
    process.exit(0);
  }
}
/** First signal shuts down cleanly; a second one while shutting down exits immediately. */
const onSignal = () => (quitting ? process.exit(0) : void quit());
process.on("SIGINT", onSignal);
process.on("SIGTERM", onSignal);
