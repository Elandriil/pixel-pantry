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

  /** What the scanner says when folders are missing or none are set (see Scanner.scan). */
  const FOLDER_COMPLAINT = /^(No library folders set|Library folder not found:)/;

  /** What needs the owner, most basic first. `view` is where the fix is, or null when it is on Home itself. */
  function problems(status) {
    const out = [];
    if (status.libraries.length === 0) out.push({ kind: "no-folders", text: "No library folders yet.", view: "folders" });
    for (const lib of status.libraries) {
      if (lib.found === false) {
        out.push({ kind: "folder-missing", text: lib.path + " can't be found. Is the drive plugged in?", view: "folders" });
      }
    }
    // A check that only found folders missing says nothing the cards above do not say, and they are live while
    // its complaint is as old as the last check: once the drive is back it would be wrong.
    if (status.lastScanError && !FOLDER_COMPLAINT.test(status.lastScanError)) {
      out.push({ kind: "scan-error", text: "The last check for new files failed: " + status.lastScanError, view: "help" });
    }
    if (!status.tmdbConfigured) out.push({ kind: "no-posters", text: "Posters and descriptions are not set up.", view: "services" });
    if (!status.tvPaired) out.push({ kind: "no-tv", text: "No TV is connected yet.", view: null });
    return out;
  }

  /**
   * The address this page will have once the server runs on the port it was told to use, or null when that is
   * the port the page came from. `status.port` is the configured port; the page's own is the one in use.
   */
  function newAddress(status, hostname, pagePort) {
    if (!status || status.port === pagePort) return null;
    return "http://" + hostname + ":" + status.port + "/admin";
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
   * What a secret field sends when its form is saved: `undefined` (leave what is stored alone), the new value,
   * or `""` to remove a stored one. A stored secret shows as the mask and can only become empty after the owner
   * chose "Change", so an empty field over a stored secret is a wish to remove it.
   */
  function secretUpdate(value, stored) {
    if (value === MASK) return undefined;
    if (value !== "") return value;
    return stored ? "" : undefined;
  }

  /** Home's headline. A status kept from before the server went quiet must not read as "all is well". */
  function homeHeadline(status, reachable) {
    if (!reachable) return "Can't reach the server";
    if (scanning(status)) return "Checking for new files…";
    return problems(status).length ? "Pixel Pantry needs a look" : "Everything's running";
  }

  /**
   * The titles that need the owner: those the scanner tried and could not place, and its unsure matches, shows
   * first. The server's list also holds titles nobody has looked up yet (a first scan under way, or no TMDB
   * key); those are not the owner's to sort out.
   */
  function reviewList(unmatched, status) {
    if (!unmatched || !status || !status.tmdbConfigured) return [];
    const tried = (e) => e.lowConfidence || e.error !== null;
    return [
      ...unmatched.shows.filter(tried).map((e) => ({ ...e, type: "show" })),
      ...unmatched.movies.filter(tried).map((e) => ({ ...e, type: "movie" })),
    ];
  }

  /** Whether a check for new files ended between two statuses, also one too short to have been seen running. */
  function scanEnded(before, after) {
    if (!before || !after || scanning(after)) return false;
    return scanning(before) || before.scan.finishedAt !== after.scan.finishedAt;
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

  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

  /** "2026-12-12" as "12 Dec 2026"; anything else comes back unchanged. */
  function shortDate(value) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value));
    if (!m) return value;
    const month = Number(m[2]);
    const day = Number(m[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return value;
    return day + " " + MONTHS[month - 1] + " " + m[1];
  }

  /** "1 episode" / "4 episodes". */
  const missingCountLabel = (n) => n + (n === 1 ? " episode" : " episodes");

  /** `show` is a row of the missing report. */
  function missingAiredLabel(show) {
    return (show.count === 1 ? "aired " : "newest aired ") + shortDate(show.newestAirDate);
  }

  /** What "Copy" puts on the clipboard: one line per range, with a plain hyphen, to paste into a search. */
  function missingCopyText(show) {
    return show.ranges.map((r) => show.title + " " + r.replace(/\u2013/g, "-")).join("\n");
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
    newAddress,
    posterUrl,
    autostartLabel,
    pathExample,
    logLevel,
    secretChanged,
    secretUpdate,
    homeHeadline,
    reviewList,
    scanEnded,
    pathCrumbs,
    folderName,
    cleanPath,
    shortDate,
    missingCountLabel,
    missingAiredLabel,
    missingCopyText,
  };
})();
