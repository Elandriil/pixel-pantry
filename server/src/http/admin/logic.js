"use strict";
// The admin page's rules: no DOM, no network. Inlined into the page before admin.js, and evaluated as it is by
// test/admin-logic.test.ts, so it stays a plain script (no import / export).
const PantryLogic = (() => {
  const MASK = "••••";
  const MINUTE = 60 * 1000;
  const HOUR = 60 * MINUTE;
  const POSTER_PATH = /^\/[A-Za-z0-9_-]+\.(jpg|jpeg|png|webp)$/;

  const plural = (n, word) => n + " " + word + (n === 1 ? "" : "s") + " ago";

  /** How long ago `then` (epoch ms) was, seen from `now`; null is "never". */
  function relativeTime(then, now) {
    if (then === null || then === undefined) return "never";
    const ms = now - then;
    if (ms < MINUTE) return "just now";
    if (ms < HOUR) return plural(Math.floor(ms / MINUTE), "minute");
    if (ms < 24 * HOUR) return plural(Math.floor(ms / HOUR), "hour");
    if (ms < 48 * HOUR) return "yesterday";
    return Math.floor(ms / (24 * HOUR)) + " days ago";
  }

  /** A scan phase in the owner's words. */
  function phaseName(phase) {
    return { walking: "Looking for files", probing: "Reading files", matching: "Finding posters" }[phase] || "";
  }

  const scanning = (status) => !!status && !!status.scan && status.scan.state === "scanning";

  /** The sidebar's status line. `status` is null when the last poll failed. */
  function statusLine(status) {
    if (!status) return { tone: "down", text: "Can't reach the server" };
    if (scanning(status)) return { tone: "busy", text: "Checking for new files…" };
    return { tone: "ok", text: "Running" };
  }

  /** Which setup steps are done, as far as the server knows. */
  function setupSteps(status) {
    return {
      folders: status.libraries.length > 0,
      posters: !!status.tmdbConfigured,
      tv: !!status.tvPaired,
      subtitles: !!status.opensubtitlesConfigured,
    };
  }

  /** The step setup shows open: the first unfinished of the three needed ones, then the optional one. */
  function openStep(steps) {
    for (const name of ["folders", "posters", "tv"]) if (!steps[name]) return name;
    return "subtitles";
  }

  /** One line under a finished setup step: what it did. */
  function setupSummary(name, status) {
    if (name === "posters") return "Connected to TMDB";
    if (name === "tv") return "A TV is connected";
    if (name === "subtitles") return "Subtitle search is on";
    const n = status.libraries.length;
    const folders = n + (n === 1 ? " folder. " : " folders. ");
    if (scanning(status)) return folders + "Looking through " + (n === 1 ? "it" : "them") + " now…";
    const c = status.counts;
    const some = (count, one, many) => count + " " + (count === 1 ? one : many);
    return folders + "Found " + some(c.tv, "TV show", "TV shows") + ", " + c.anime + " anime and " + some(c.movies, "movie", "movies") + ".";
  }

  /** Where a visit without a view in the address lands. */
  function landingView(status) {
    return status.setupDone ? "home" : "setup";
  }

  /** What needs the owner, most basic first. `view` is where the fix is, or null when it is on Home itself. */
  function problems(status) {
    const out = [];
    if (status.libraries.length === 0) out.push({ kind: "no-folders", text: "No library folders yet.", view: "folders" });
    for (const lib of status.libraries) {
      if (lib.found === false) {
        out.push({ kind: "folder-missing", text: lib.path + " can't be found. Is the drive plugged in?", view: "folders" });
      }
    }
    // with no folders the scan's own complaint only repeats the first card
    if (status.lastScanError && status.libraries.length > 0) {
      out.push({ kind: "scan-error", text: "The last check for new files failed: " + status.lastScanError, view: "help" });
    }
    if (!status.tmdbConfigured) out.push({ kind: "no-posters", text: "Posters and descriptions are not set up.", view: "services" });
    if (!status.tvPaired) out.push({ kind: "no-tv", text: "No TV is connected yet.", view: null });
    return out;
  }

  /** A TMDB image address for a poster path, or null for anything that is not a plain `/name.jpg`. */
  function posterUrl(posterPath) {
    if (typeof posterPath !== "string" || !POSTER_PATH.test(posterPath)) return null;
    return "https://image.tmdb.org/t/p/w185" + posterPath;
  }

  function autostartLabel(platform) {
    return platform === "darwin" ? "Start at login" : "Start with Windows";
  }

  /** An example folder path for the paste field. */
  function pathExample(platform) {
    if (platform === "darwin") return "/Users/you/Movies";
    if (platform === "linux") return "/home/you/media";
    return "D:\\Media\\TV";
  }

  /** The level of a log line (`<time> LEVEL message`). */
  function logLevel(line) {
    const level = String(line).split(" ")[1];
    if (level === "ERROR") return "error";
    if (level === "WARN") return "warn";
    return "info";
  }

  /** Whether a secret field holds something new: not empty, and not the mask the server sends for a stored value. */
  function secretChanged(value) {
    return value !== "" && value !== MASK;
  }

  /**
   * The steps that lead to a folder, each with its own full path, for the folder browser's breadcrumb. Knows
   * Windows drives (`C:\\Media`), network shares (`\\\\nas\\media`, one step: the share) and `/` paths.
   */
  function pathCrumbs(path) {
    if (!path) return [];
    let root;
    let rest;
    let sep = "\\";
    const share = /^\\\\([^\\]+)\\([^\\]+)\\?(.*)$/.exec(path);
    const drive = /^([A-Za-z]:)[\\/]?(.*)$/.exec(path);
    if (share) {
      const name = "\\\\" + share[1] + "\\" + share[2];
      root = { name, path: name + "\\" };
      rest = share[3];
    } else if (drive) {
      root = { name: drive[1], path: drive[1] + "\\" };
      rest = drive[2];
    } else {
      sep = "/";
      root = { name: "/", path: "/" };
      rest = path;
    }
    const crumbs = [root];
    let current = root.path;
    for (const part of rest.split(/[\\/]/).filter(Boolean)) {
      current = current.endsWith(sep) ? current + part : current + sep + part;
      crumbs.push({ name: part, path: current });
    }
    return crumbs;
  }

  /** The name of the folder a path ends in. */
  function folderName(path) {
    const crumbs = pathCrumbs(path);
    return crumbs.length ? crumbs[crumbs.length - 1].name : "";
  }

  /** A pasted path, trimmed, without the quotes Explorer's "Copy as path" puts around it. */
  function cleanPath(value) {
    const t = String(value).trim();
    const m = /^"(.*)"$/.exec(t) || /^'(.*)'$/.exec(t);
    return (m ? m[1] : t).trim();
  }

  return {
    MASK,
    relativeTime,
    phaseName,
    scanning,
    statusLine,
    setupSteps,
    openStep,
    setupSummary,
    landingView,
    problems,
    posterUrl,
    autostartLabel,
    pathExample,
    logLevel,
    secretChanged,
    pathCrumbs,
    folderName,
    cleanPath,
  };
})();
