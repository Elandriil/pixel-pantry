"use strict";
// Everything on the admin page that touches the DOM or the network. Rules without either live in logic.js.
// Text from the server (titles, paths, log lines, error messages) is untrusted: it only ever goes in as text.
const L = PantryLogic;
const byId = (id) => document.getElementById(id);

/**
 * Builds an element. `props`: `class`, `text`, `attrs` (attributes; false / null skips one), `on` (listeners);
 * anything else is set as a property. `children`: nodes and strings; null and false are skipped.
 */
function el(tag, props = {}, children = []) {
  const e = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null) continue;
    if (key === "class") e.className = value;
    else if (key === "text") e.textContent = value;
    else if (key === "attrs") {
      for (const [name, v] of Object.entries(value)) {
        if (v !== null && v !== undefined && v !== false) e.setAttribute(name, v === true ? "" : String(v));
      }
    } else if (key === "on") {
      for (const [event, fn] of Object.entries(value)) e.addEventListener(event, fn);
    } else e[key] = value;
  }
  for (const child of [].concat(children)) {
    if (child !== null && child !== undefined && child !== false) e.append(child);
  }
  return e;
}

/** Every request to the server goes through here. Throws an Error carrying the server's message. */
async function api(path, opts = {}) {
  const init = { ...opts };
  if (init.body !== undefined) {
    init.headers = { "Content-Type": "application/json" };
    init.body = JSON.stringify(init.body);
  }
  const res = await fetch("/admin/api/" + path, init);
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error((data && data.error) || "HTTP " + res.status);
  return data;
}

// ---------- state ----------

/**
 * `status` is the last answer of /admin/api/status (kept while the server cannot be reached, so views keep what
 * they show); `reachable` says whether the last poll got through. `unmatched` is the Needs a look list.
 */
const state = { status: null, reachable: true, unmatched: null, view: null };

const listeners = { status: new Set(), unmatched: new Set() };
function subscribe(kind, fn) {
  listeners[kind].add(fn);
  return () => listeners[kind].delete(fn);
}
function emit(kind) {
  for (const fn of [...listeners[kind]]) {
    try {
      fn();
    } catch (err) {
      console.error(err);
    }
  }
}
/** `fn` runs after every status poll, successful or not. Returns the function that stops it. */
const onStatus = (fn) => subscribe("status", fn);
/** `fn` runs whenever the Needs a look list was fetched again. */
const onUnmatched = (fn) => subscribe("unmatched", fn);

const POLL_IDLE_MS = 15000;
const POLL_FAST_MS = 3000;
let statusTimer = null;
let pollRun = 0;
/** A view that needs fresh status sooner (setup waiting for the TV) sets this while it is open. */
let fastPoll = false;

async function refreshStatus() {
  const run = ++pollRun;
  clearTimeout(statusTimer);
  let next = null;
  try {
    next = await api("status");
  } catch {}
  // a newer call started while this one waited: it owns the result and the one timer
  if (run !== pollRun) return;
  const wasScanning = L.scanning(state.status);
  state.reachable = next !== null;
  if (next) state.status = next;
  renderShell();
  if (next && !state.view) route();
  emit("status");
  if (next && wasScanning && !L.scanning(next)) refreshUnmatched();
  const fast = !next || L.scanning(next) || fastPoll;
  statusTimer = setTimeout(refreshStatus, fast ? POLL_FAST_MS : POLL_IDLE_MS);
}

async function refreshUnmatched() {
  try {
    state.unmatched = await api("unmatched");
  } catch {
    return;
  }
  renderShell();
  emit("unmatched");
}

const unmatchedCount = () => (state.unmatched ? state.unmatched.shows.length + state.unmatched.movies.length : 0);

// ---------- feedback ----------

/** A short confirmation that goes away by itself. */
function toast(text) {
  const t = el("div", { class: "toast" }, [el("span", { text })]);
  byId("toasts").append(t);
  setTimeout(() => t.remove(), 4000);
}

/** An error that stays until closed: what happened in plain words, then the server's own message. */
function toastError(what, err) {
  const detail = err && err.message ? err.message : "";
  const t = el("div", { class: "toast error", attrs: { role: "alert" } }, [
    el("span", {}, [what, detail ? el("span", { class: "detail", text: detail }) : null]),
    el("button", { class: "btn-quiet", type: "button", text: "Close", on: { click: () => t.remove() } }),
  ]);
  byId("toasts").append(t);
}

/**
 * A button whose click may be async: it stays disabled until the click's work is done, so a second click cannot
 * send the request twice. `kind`: "" (main action), "secondary", "danger" or "quiet" (a text link).
 */
function button(label, onClick, kind = "") {
  const b = el("button", { type: "button", class: kind === "quiet" ? "btn-quiet" : ("btn " + kind).trim(), text: label });
  b.addEventListener("click", async () => {
    if (b.dataset.busy) return;
    b.dataset.busy = "1";
    b.disabled = true;
    try {
      await onClick(b);
    } finally {
      delete b.dataset.busy;
      b.disabled = b.dataset.locked === "1";
    }
  });
  return b;
}

/** Disables a `button()` for a reason of the view's own (a scan is running), without fighting its busy state. */
function lock(b, locked) {
  b.dataset.locked = locked ? "1" : "";
  if (!b.dataset.busy) b.disabled = locked;
}

let dialogSeq = 0;
/** A modal dialog with a title, an empty body and footer to fill, and `result`: what `close(value)` was given (null for Esc). */
function makeDialog(title) {
  const head = el("h2", { text: title, id: "dialog-title-" + ++dialogSeq });
  const body = el("div", { class: "dialog-body" });
  const foot = el("div", { class: "dialog-foot" });
  const dialog = el("dialog", { class: "dialog", attrs: { "aria-labelledby": head.id } }, [
    el("div", { class: "dialog-inner" }, [el("div", { class: "dialog-head" }, [head]), body, foot]),
  ]);
  let value = null;
  const result = new Promise((resolve) => {
    dialog.addEventListener("close", () => {
      dialog.remove();
      resolve(value);
    });
  });
  document.body.append(dialog);
  return {
    dialog,
    head,
    body,
    foot,
    result,
    open: () => dialog.showModal(),
    close: (v) => {
      value = v;
      dialog.close();
    },
  };
}

/** Asks before something that cannot be taken back. Resolves true only for the confirm button. */
async function confirmDialog({ title, body, confirmLabel, danger = false }) {
  const d = makeDialog(title);
  d.body.append(el("p", { text: body }));
  // Cancel comes first, so it is what Enter hits by default
  d.foot.append(
    button("Cancel", () => d.close(false), "secondary"),
    button(confirmLabel, () => d.close(true), danger ? "danger" : ""),
  );
  d.open();
  return (await d.result) === true;
}

// ---------- shell: menu, status line, views ----------

const VIEWS = [
  { name: "setup", label: "Setup" },
  { name: "home", label: "Home" },
  { name: "folders", label: "Library folders" },
  { name: "review", label: "Needs a look" },
  { name: "services", label: "Posters & subtitles" },
  { name: "settings", label: "Settings" },
  { name: "help", label: "Help & logs" },
];
const labelOf = (name) => VIEWS.find((v) => v.name === name).label;

const views = {};
/** Registers what a view shows: `render(container)` fills the empty content area, `leave()` runs when it closes. */
function defineView(name, impl) {
  views[name] = impl;
}

let cleanups = [];
/** `undo` runs when the open view closes (pass what `onStatus` returned, or a function clearing a timer). */
function whileOpen(undo) {
  cleanups.push(undo);
}

/** A view's heading, with an optional line under it. */
function pageHead(title, lead) {
  return el("header", { class: "head" }, [el("h1", { text: title }), lead ? el("p", { class: "lead", text: lead }) : null]);
}

const navLinks = {};
function buildNav() {
  for (const v of VIEWS) {
    const extra = el("span", { hidden: true });
    const a = el("a", { href: "#/" + v.name, class: v.name === "setup" ? "nav-setup" : "" }, [el("span", { text: v.label }), extra]);
    navLinks[v.name] = { a, extra };
    byId("nav").append(a);
  }
  navLinks.setup.a.hidden = true;
}

/** Menu and status line from the current state. Updates in place, so keyboard focus in the menu survives a poll. */
function renderShell() {
  const s = state.status;
  const line = L.statusLine(state.reachable ? s : null);
  byId("server-state").dataset.tone = s || !state.reachable ? line.tone : "busy";
  byId("server-state-text").textContent = s || !state.reachable ? line.text : "Connecting…";

  for (const v of VIEWS) {
    const { a } = navLinks[v.name];
    if (v.name === state.view) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  const setup = navLinks.setup;
  setup.a.hidden = !s || s.setupDone;
  if (s && !s.setupDone) {
    const done = Object.values(L.setupSteps(s)).filter(Boolean).length;
    setup.extra.className = "progress-note";
    setup.extra.textContent = done + " of 4";
    setup.extra.hidden = false;
  }
  const count = unmatchedCount();
  const review = navLinks.review.extra;
  review.className = "count";
  review.textContent = String(count);
  review.setAttribute("aria-label", count + (count === 1 ? " title" : " titles"));
  review.hidden = count === 0;
}

function show(name) {
  for (const undo of cleanups.splice(0)) {
    try {
      undo();
    } catch (err) {
      console.error(err);
    }
  }
  const previous = state.view;
  if (previous && views[previous] && views[previous].leave) views[previous].leave();
  state.view = name;
  const container = byId("view");
  container.replaceChildren();
  document.title = labelOf(name) + " – Pixel Pantry";
  if (views[name]) views[name].render(container);
  else container.append(pageHead(labelOf(name)));
  renderShell();
  if (previous) {
    // a view change, not the first paint: start at its top, and tell a screen reader where it is
    window.scrollTo(0, 0);
    container.focus({ preventScroll: true });
  }
}

/** Shows the view the address names. Nothing is shown before the first status answer: views can count on one. */
function route() {
  const s = state.status;
  if (!s) return;
  const name = location.hash.replace(/^#\/?/, "");
  const known = VIEWS.some((v) => v.name === name);
  if (!known) return void location.replace("#/" + L.landingView(s));
  // setup is over for good once it is done
  if (name === "setup" && s.setupDone) return void location.replace("#/home");
  if (name !== state.view) show(name);
}

/** Goes to a view. */
function go(name) {
  if (location.hash === "#/" + name) route();
  else location.hash = "#/" + name;
}

// ---------- pieces more than one view uses ----------

/** The TV code as six boxes. `update(pin)` changes the digits in place. */
function pinBlock(pin) {
  const box = el("div", { class: "pin", attrs: { role: "img" } });
  const update = (value) => {
    const digits = String(value || "").split("");
    box.setAttribute("aria-label", "TV code: " + digits.join(" "));
    box.replaceChildren(...digits.map((d) => el("b", { text: d, attrs: { "aria-hidden": "true" } })));
  };
  update(pin);
  return Object.assign(box, { update });
}

/** "Check for new files": starts a scan; disabled while one runs. Only for use inside a view's render. */
function rescanButton(kind = "secondary") {
  const b = button(
    "Check for new files",
    async () => {
      try {
        await api("scan", { method: "POST" });
      } catch (err) {
        toastError("Couldn't start checking for new files.", err);
      }
      await refreshStatus();
    },
    kind,
  );
  const update = () => lock(b, L.scanning(state.status));
  update();
  whileOpen(onStatus(update));
  return b;
}

/** A progress bar drawn as a row of pixels, with a line of text above it. `update(label, done, total)`. */
function meter() {
  const text = el("span");
  const numbers = el("span");
  const fill = el("i");
  const bar = el("div", { class: "meter", attrs: { role: "progressbar", "aria-valuemin": 0, "aria-valuemax": 100 } }, [fill]);
  const box = el("div", {}, [el("div", { class: "meter-label" }, [text, numbers]), bar]);
  const update = (label, done, total) => {
    const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
    text.textContent = label;
    numbers.textContent = total > 0 ? done + " of " + total : "";
    fill.style.width = pct + "%";
    bar.setAttribute("aria-valuenow", pct);
    bar.setAttribute("aria-label", label);
  };
  return Object.assign(box, { update });
}

const plural = (n, one, many) => n + " " + (n === 1 ? one : many);

/** Every title waiting in Needs a look, shows and movies together, by name. */
function reviewEntries() {
  const u = state.unmatched;
  if (!u) return [];
  return [...u.shows.map((e) => ({ ...e, type: "show" })), ...u.movies.map((e) => ({ ...e, type: "movie" }))].sort((a, b) =>
    a.parsedTitle.localeCompare(b.parsedTitle, undefined, { sensitivity: "base" }),
  );
}

// ---------- Home ----------

defineView("home", {
  render(container) {
    const headline = el("h1");
    const address = el("p", { class: "lead" });
    const problemList = el("div", { class: "stack" });

    // Connect a TV
    const pin = pinBlock(state.status.pairingPin);
    const tvState = el("p", { class: "small" });
    const newCode = button(
      "Get a new code",
      async () => {
        const yes = await confirmDialog({
          title: "Get a new code?",
          body: "Every TV will ask for the new code the next time it connects.",
          confirmLabel: "Get a new code",
          danger: true,
        });
        if (!yes) return;
        try {
          await api("pairing/reset", { method: "POST" });
          toast("New code ready");
        } catch (err) {
          toastError("Couldn't make a new code.", err);
        }
        await refreshStatus();
      },
      "quiet",
    );
    const tv = el("section", { class: "panel" }, [
      el("h2", { text: "Connect a TV" }),
      el("p", { class: "muted", text: "Open Pixel Pantry on the TV and type this code. You only do it once." }),
      pin,
      tvState,
      el("p", { class: "small" }, [newCode]),
    ]);

    // Your library
    const counts = el("p", { class: "counts" });
    const lastChecked = el("span", { class: "muted" });
    const idle = el("div", { class: "actions" }, [rescanButton(), lastChecked]);
    const progress = meter();
    const library = el("section", { class: "panel" }, [el("h2", { text: "Your library" }), counts, idle, progress]);

    // Needs a look
    const reviewTitle = el("h2");
    const reviewList = el("ul", { class: "title-list" });
    const review = el("section", { class: "panel" }, [
      reviewTitle,
      el("p", { class: "muted", text: "Pixel Pantry couldn't tell for sure which show or movie these are." }),
      reviewList,
      el("div", { class: "actions" }, [el("a", { class: "btn", href: "#/review", text: "Pick the right ones" })]),
    ]);

    container.append(el("header", { class: "head" }, [headline, address]), problemList, tv, library, review);

    const count = (n, one, many) => el("span", {}, [el("b", { text: String(n) }), " " + (n === 1 ? one : many)]);

    const update = () => {
      const s = state.status;
      const found = L.problems(s);
      const busy = L.scanning(s);
      headline.textContent = busy ? "Checking for new files…" : found.length ? "Pixel Pantry needs a look" : "Everything's running";
      address.textContent = s.lanAddresses.length
        ? "Your TV reaches this computer at " + s.lanAddresses[0] + ":" + s.port + "."
        : "This computer has no network address right now, so a TV can't reach it.";

      problemList.hidden = found.length === 0;
      problemList.replaceChildren(
        ...found.map((p) =>
          el("div", { class: "notice" + (p.kind === "folder-missing" || p.kind === "scan-error" ? " bad" : "") }, [
            el("span", { text: p.text }),
            p.view ? el("a", { class: "btn secondary", href: "#/" + p.view, text: PROBLEM_ACTIONS[p.kind] }) : null,
          ]),
        ),
      );

      pin.update(s.pairingPin);
      tvState.className = "small " + (s.tvPaired ? "ok-text" : "muted");
      tvState.textContent = !s.tvPaired
        ? "No TV has used this code yet."
        : s.tvLastSeenAt === null
          ? "A TV is connected."
          : "A TV is connected, last seen " + L.relativeTime(s.tvLastSeenAt, Date.now()) + ".";

      counts.replaceChildren(
        count(s.counts.tv, "TV show", "TV shows"),
        count(s.counts.anime, "anime", "anime"),
        count(s.counts.movies, "movie", "movies"),
      );
      idle.hidden = busy;
      progress.hidden = !busy;
      lastChecked.textContent = "Last checked " + L.relativeTime(s.scan.finishedAt, Date.now());
      if (busy) progress.update(L.phaseName(s.scan.phase) || "Checking for new files", s.scan.filesProcessed, s.scan.filesSeen);
    };

    const updateReview = () => {
      const entries = reviewEntries();
      review.hidden = entries.length === 0;
      reviewTitle.textContent = plural(entries.length, "title needs a look", "titles need a look");
      reviewList.replaceChildren(...entries.slice(0, 3).map((e) => el("li", { text: e.parsedTitle })));
    };

    update();
    updateReview();
    whileOpen(onStatus(update));
    whileOpen(onUnmatched(updateReview));
  },
});

/** What the button on a Home problem card says. */
const PROBLEM_ACTIONS = {
  "no-folders": "Add a folder",
  "folder-missing": "Open library folders",
  "scan-error": "See what happened",
  "no-posters": "Set up posters",
};

// ---------- Settings ----------

defineView("settings", {
  render(container) {
    // start with the computer
    const autostart = el("input", { type: "checkbox", disabled: true });
    autostart.addEventListener("change", async () => {
      autostart.disabled = true;
      try {
        await api("config", { method: "PUT", body: { startWithWindows: autostart.checked } });
        toast("Saved");
      } catch (err) {
        autostart.checked = !autostart.checked;
        toastError("Couldn't save that setting.", err);
      }
      autostart.disabled = false;
    });
    const startup = el("section", { class: "panel" }, [
      el("h2", { text: "Starting up" }),
      el("label", { class: "switch" }, [autostart, el("span", { text: L.autostartLabel(state.status.platform) })]),
      el("p", { class: "muted small", text: "Pixel Pantry starts by itself when this computer is turned on, so the TV always finds it." }),
    ]);

    // port
    const port = el("input", { class: "input", type: "number", id: "port", min: 1, max: 65535, attrs: { inputmode: "numeric" } });
    const portError = el("p", { class: "field-error", hidden: true, attrs: { role: "alert" } });
    const restart = el("div", { class: "notice", hidden: true, attrs: { role: "status" } });
    const savePort = button("Save port", async () => {
      const value = Number(port.value);
      const valid = Number.isInteger(value) && value >= 1 && value <= 65535;
      portError.hidden = valid;
      port.setAttribute("aria-invalid", String(!valid));
      if (!valid) {
        portError.textContent = "The port is a whole number from 1 to 65535.";
        return;
      }
      try {
        const r = await api("config", { method: "PUT", body: { port: value } });
        if (r.restartRequired) {
          restart.replaceChildren(
            el("span", {
              text: "Restart Pixel Pantry to use the new port. After that this page is at http://localhost:" + value + "/admin.",
            }),
          );
          restart.hidden = false;
        } else toast("Saved");
      } catch (err) {
        toastError("Couldn't save the port.", err);
      }
    });
    const network = el("section", { class: "panel" }, [
      el("h2", { text: "Port" }),
      el("div", { class: "field" }, [
        el("label", { attrs: { for: "port" }, text: "Port number" }),
        port,
        portError,
        el("span", {
          class: "hint",
          text: "The number at the end of this page's address, which the TV uses too. Change it only if another program on this computer needs the same one. A change takes effect after a restart.",
        }),
      ]),
      el("div", { class: "actions" }, [savePort]),
      restart,
    ]);

    // quit
    const quit = button(
      "Quit server",
      async () => {
        const yes = await confirmDialog({
          title: "Quit Pixel Pantry?",
          body: "The TV app will stop working until it is started again.",
          confirmLabel: "Quit server",
          danger: true,
        });
        if (!yes) return;
        try {
          await api("quit", { method: "POST" });
        } catch (err) {
          return void toastError("Couldn't quit the server.", err);
        }
        stopped();
      },
      "danger",
    );
    const stop = el("section", { class: "panel" }, [
      el("h2", { text: "Quit" }),
      el("p", { class: "muted", text: "Stops Pixel Pantry on this computer. Start it again the way you usually do." }),
      el("div", { class: "actions" }, [quit]),
    ]);

    container.append(pageHead("Settings"), startup, network, stop);

    api("config")
      .then((c) => {
        autostart.checked = c.startWithWindows;
        autostart.disabled = false;
        port.value = c.port;
      })
      .catch((err) => toastError("Couldn't load the settings.", err));
  },
});

/** After Quit: nothing on the page works any more, so it says so and stops asking the server. */
function stopped() {
  pollRun++;
  clearTimeout(statusTimer);
  for (const undo of cleanups.splice(0)) undo();
  document.title = "Pixel Pantry has stopped";
  document.body.replaceChildren(
    el("main", { class: "view stopped" }, [
      el("h1", { text: "Pixel Pantry has stopped." }),
      el("p", { class: "lead", text: "Start it again to use this page and the TV app." }),
    ]),
  );
}

// ---------- Help & logs ----------

defineView("help", {
  render(container) {
    const scanError = el("div", { class: "notice bad", hidden: true });
    const addresses = el("ul", { class: "address-list" });
    const version = el("p", { class: "muted small" });
    const reach = el("section", { class: "panel" }, [
      el("h2", { text: "If the TV can't find this computer" }),
      el("p", { class: "muted", text: "Both need to be on the same home network. If the TV still doesn't find it, type one of these addresses on the TV." }),
      addresses,
      version,
    ]);

    const onlyProblems = el("input", { type: "checkbox" });
    const list = el("div", { class: "log", attrs: { role: "log", tabindex: 0, "aria-label": "Activity log" } });
    let lines = [];
    const shown = () => (onlyProblems.checked ? lines.filter((l) => L.logLevel(l) !== "info") : lines);
    const draw = () => {
      const atBottom = list.scrollTop + list.clientHeight >= list.scrollHeight - 4;
      const visible = shown();
      list.replaceChildren(
        ...(visible.length
          ? visible.map((l) => el("div", { class: "log-line " + L.logLevel(l), text: l }))
          : [el("div", { class: "muted", text: onlyProblems.checked ? "No problems in the log." : "Nothing in the log yet." })]),
      );
      if (atBottom) list.scrollTop = list.scrollHeight;
    };
    onlyProblems.addEventListener("change", draw);
    const copy = button(
      "Copy",
      async () => {
        try {
          await navigator.clipboard.writeText(shown().join("\n"));
          toast("Copied");
        } catch (err) {
          toastError("Couldn't copy the log.", err);
        }
      },
      "secondary",
    );
    const log = el("section", { class: "panel" }, [
      el("h2", { text: "Activity log" }),
      el("p", { class: "muted", text: "What Pixel Pantry has been doing. Useful when asking someone for help." }),
      el("div", { class: "actions" }, [el("label", { class: "switch" }, [onlyProblems, el("span", { text: "Only problems" })]), copy]),
      list,
    ]);

    container.append(pageHead("Help & logs"), scanError, reach, log);

    const update = () => {
      const now = state.status;
      scanError.hidden = !now.lastScanError;
      scanError.replaceChildren(el("span", { text: "The last check for new files failed: " + now.lastScanError }));
      addresses.replaceChildren(
        ...(now.lanAddresses.length
          ? now.lanAddresses.map((ip) => el("li", { text: "http://" + ip + ":" + now.port }))
          : [el("li", { class: "muted", text: "No network address found." })]),
      );
      version.textContent = "Pixel Pantry server, version " + now.version;
    };
    update();
    whileOpen(onStatus(update));

    const load = async () => {
      try {
        const next = (await api("log?n=200")).lines;
        // leave the list alone when nothing new came in, so a text selection survives
        if (next.length === lines.length && next[next.length - 1] === lines[lines.length - 1]) return;
        lines = next;
        draw();
      } catch {}
    };
    draw();
    load().then(() => (list.scrollTop = list.scrollHeight));
    const timer = setInterval(load, 5000);
    whileOpen(() => clearInterval(timer));
  },
});

// ---------- start ----------

function start() {
  buildNav();
  byId("view").append(el("p", { class: "muted", text: "Loading…" }));
  window.addEventListener("hashchange", route);
  // a tab that was in the background catches up at once instead of waiting for its next poll
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) refreshStatus();
  });
  refreshStatus();
  refreshUnmatched();
}
start();
