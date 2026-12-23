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
  let res;
  try {
    res = await fetch("/admin/api/" + path, init);
  } catch {
    // the browser's own words here are "Failed to fetch" or "Load failed"
    throw new Error("Pixel Pantry isn't answering.");
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error((data && data.error) || "HTTP " + res.status);
  return data;
}

// ---------- state ----------

/**
 * `status` is the last answer of /admin/api/status (kept while the server cannot be reached, so views keep what
 * they show); `reachable` says whether the last poll got through. `unmatched` is the Needs a look list.
 */
const state = { status: null, reachable: true, unmatched: null, missing: null, view: null };

const listeners = { status: new Set(), unmatched: new Set(), missing: new Set() };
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
/** `fn` runs whenever the Missing episodes report was fetched again. */
const onMissing = (fn) => subscribe("missing", fn);

const POLL_IDLE_MS = 15000;
const POLL_FAST_MS = 3000;
let statusTimer = null;
let pollRun = 0;
/** A view that needs fresh status sooner (setup waiting for the TV) sets this while it is open. */
let fastPoll = false;

/** After Quit the page is one notice: nothing polls or routes any more. */
let halted = false;
let latestPoll = Promise.resolve();

/** Fetches the status and tells the views. Resolves once `state` holds the newest answer asked for. */
function refreshStatus() {
  if (halted) return Promise.resolve();
  latestPoll = pollStatus(++pollRun);
  return latestPoll;
}

async function pollStatus(run) {
  clearTimeout(statusTimer);
  let next = null;
  try {
    next = await api("status");
  } catch {}
  // a newer call started while this one waited: it owns the result and the one timer, and whoever awaits this
  // call reads `state` afterwards, so it is done only when the newer one is
  if (run !== pollRun) return latestPoll;
  const before = state.status;
  state.reachable = next !== null;
  if (next) state.status = next;
  renderShell();
  if (next && !state.view) route();
  emit("status");
  if (next && L.scanEnded(before, next)) {
    refreshUnmatched();
    refreshMissing();
  }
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

async function refreshMissing() {
  try {
    state.missing = await api("missing");
  } catch {
    return;
  }
  renderShell();
  emit("missing");
}

/** The port the server listens on right now: the one this page came from (`status.port` is the configured one). */
const pagePort = () => Number(location.port) || (location.protocol === "https:" ? 443 : 80);
/** Where the page will be after a restart on a changed port, or null. */
const movedTo = () => L.newAddress(state.status, location.hostname, pagePort());
/** Writes text only when it differs, so a screen reader is not told the same thing at every poll. */
const setText = (node, text) => {
  if (node.textContent !== text) node.textContent = text;
};

const unmatchedCount = () => L.reviewList(state.unmatched, state.status).length;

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
      // a disabled button cannot hold focus, so a dialog it opened had nowhere to give focus back to
      if (document.activeElement === document.body && b.isConnected && !b.disabled && !document.querySelector("dialog[open]")) {
        b.focus();
      }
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
  { name: "missing", label: "Missing episodes" },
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
/** Shown under the status line when the server is gone and its port was changed: it is probably there now. */
const movedLink = el("a", { class: "server-moved", hidden: true, text: "Try its new address" });

function buildNav() {
  for (const v of VIEWS) {
    const extra = el("span", { hidden: true });
    const a = el("a", { href: "#/" + v.name, class: v.name === "setup" ? "nav-setup" : "" }, [el("span", { text: v.label }), extra]);
    navLinks[v.name] = { a, extra };
    byId("nav").append(a);
  }
  navLinks.setup.a.hidden = true;
  byId("server-state").after(movedLink);
}

/** Menu and status line from the current state. Updates in place, so keyboard focus in the menu survives a poll. */
function renderShell() {
  const s = state.status;
  const line = L.statusLine(state.reachable ? s : null);
  byId("server-state").dataset.tone = s || !state.reachable ? line.tone : "busy";
  setText(byId("server-state-text"), s || !state.reachable ? line.text : "Connecting…");
  const to = state.reachable ? null : movedTo();
  movedLink.hidden = !to;
  if (to) movedLink.href = to;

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
  const shows = state.missing ? state.missing.shows.length : 0;
  const missing = navLinks.missing.extra;
  missing.className = "count";
  missing.textContent = String(shows);
  missing.setAttribute("aria-label", shows + (shows === 1 ? " show" : " shows"));
  missing.hidden = shows === 0;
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
  if (!s || halted) return;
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
  return L.reviewList(state.unmatched, state.status).sort((a, b) =>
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
    const awake = el("p", { class: "small muted", hidden: true, text: "Keeping this computer awake: the TV is using it" });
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
      awake,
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

    let drawnProblems = null;
    const update = () => {
      const s = state.status;
      const found = L.problems(s);
      // what is shown below is the last answer the server gave; while it is quiet, nothing here claims to be live
      const busy = state.reachable && L.scanning(s);
      headline.textContent = L.homeHeadline(s, state.reachable);
      setText(
        address,
        !state.reachable
          ? "Pixel Pantry isn't answering. This page catches up by itself once it is running again."
          : s.lanAddresses.length
            ? "Your TV reaches this computer at " + s.lanAddresses[0] + ":" + pagePort() + "."
            : "This computer has no network address right now, so a TV can't reach it.",
      );

      problemList.hidden = found.length === 0;
      // redrawn only when the problems changed, so a card's button keeps the keyboard between polls
      const cards = JSON.stringify(found);
      if (cards !== drawnProblems) {
        drawnProblems = cards;
        problemList.replaceChildren(
          ...found.map((p) =>
            el("div", { class: "notice" + (p.kind === "folder-missing" || p.kind === "scan-error" ? " bad" : "") }, [
              el("span", { text: p.text }),
              p.view ? el("a", { class: "btn secondary", href: "#/" + p.view, text: PROBLEM_ACTIONS[p.kind] }) : null,
            ]),
          ),
        );
      }

      pin.update(s.pairingPin);
      tvState.className = "small " + (s.tvPaired ? "ok-text" : "muted");
      tvState.textContent = !s.tvPaired
        ? "No TV has used this code yet."
        : s.tvLastSeenAt === null
          ? "A TV is connected."
          : "A TV is connected, last seen " + L.relativeTime(s.tvLastSeenAt, Date.now()) + ".";
      awake.hidden = !(state.reachable && s.keepAwakeHolding);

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
    /** A switch for one boolean of the config, saved as soon as it is flicked. Enabled once the config is loaded. */
    const settingSwitch = (field) => {
      const input = el("input", { type: "checkbox", disabled: true });
      // while a change is being saved the switch stays enabled (disabling it would drop the keyboard's place);
      // a second flick in that moment is undone instead
      let saving = false;
      input.addEventListener("change", async () => {
        if (saving) return void (input.checked = !input.checked);
        saving = true;
        try {
          await api("config", { method: "PUT", body: { [field]: input.checked } });
          toast("Saved");
        } catch (err) {
          input.checked = !input.checked;
          toastError("Couldn't save that setting.", err);
        }
        saving = false;
      });
      return input;
    };

    // start with the computer
    const autostart = settingSwitch("startWithWindows");
    const startup = el("section", { class: "panel" }, [
      el("h2", { text: "Starting up" }),
      el("label", { class: "switch" }, [autostart, el("span", { text: L.autostartLabel(state.status.platform) })]),
      el("p", { class: "muted small", text: "Pixel Pantry starts by itself when this computer is turned on, so the TV always finds it." }),
    ]);

    // keep the computer awake: only where this platform has a way to
    const keepAwake = settingSwitch("keepAwake");
    const sleep = el("section", { class: "panel", hidden: !state.status.keepAwakeSupported }, [
      el("h2", { text: "Sleep" }),
      el("label", { class: "switch" }, [keepAwake, el("span", { text: "Keep this computer awake while the TV is in use" })]),
      el("p", {
        class: "muted small",
        text: "So the TV doesn't lose Pixel Pantry halfway through an episode. Once the TV has been left alone for 15 minutes, this computer sleeps as usual.",
      }),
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
        await api("config", { method: "PUT", body: { port: value } });
        toast("Saved");
      } catch (err) {
        return void toastError("Couldn't save the port.", err);
      }
      await refreshStatus();
    });
    // from the status, not from the click: the notice is still there after leaving Settings or reloading the page
    const showRestart = () => {
      const to = movedTo();
      restart.hidden = !to;
      if (!to || restart.dataset.to === to) return;
      restart.dataset.to = to;
      restart.replaceChildren(
        el("span", {}, ["Restart Pixel Pantry to use the new port. After that this page is at ", el("a", { href: to, text: to }), "."]),
      );
    };
    showRestart();
    whileOpen(onStatus(showRestart));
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

    container.append(pageHead("Settings"), startup, sleep, network, stop);

    api("config")
      .then((c) => {
        autostart.checked = c.startWithWindows;
        autostart.disabled = false;
        keepAwake.checked = c.keepAwake;
        keepAwake.disabled = false;
        port.value = c.port;
      })
      .catch((err) => toastError("Couldn't load the settings.", err));
  },
});

/**
 * After Quit: nothing on the page works any more, so it says so and stops. It keeps asking quietly whether the
 * server is back, and opens the page again when it is.
 */
function stopped() {
  const to = movedTo();
  halted = true;
  pollRun++;
  clearTimeout(statusTimer);
  for (const undo of cleanups.splice(0)) undo();
  document.title = "Pixel Pantry has stopped";
  document.body.replaceChildren(
    el("main", { class: "view stopped" }, [
      el("h1", { text: "Pixel Pantry has stopped." }),
      el("p", { class: "lead", text: "Start it again to use the TV app. This page opens again by itself once it is running." }),
      to ? el("p", { class: "lead" }, ["Its port was changed, so after the restart this page is at ", el("a", { href: to, text: to }), "."]) : null,
    ]),
  );
  // the server takes a moment to go: only an answer that comes after a silence means it was started again
  let gone = false;
  setInterval(async () => {
    try {
      await api("status");
    } catch {
      gone = true;
      return;
    }
    if (gone) location.reload();
  }, POLL_FAST_MS);
}

// ---------- Help & logs ----------

defineView("help", {
  render(container) {
    const scanError = el("div", { class: "notice bad", hidden: true });
    const addresses = el("ul", { class: "address-list" });
    const version = el("p", { class: "muted small" });
    const tvApp = el("p", { class: "muted small" });
    const reach = el("section", { class: "panel" }, [
      el("h2", { text: "If the TV can't find this computer" }),
      el("p", { class: "muted", text: "Both need to be on the same home network. If the TV still doesn't find it, type one of these addresses on the TV." }),
      addresses,
      version,
      tvApp,
    ]);

    const onlyProblems = el("input", { type: "checkbox" });
    // a group, not role="log": the list is redrawn whole, and a live region would read all of it out again
    const list = el("div", { class: "log", attrs: { role: "group", tabindex: 0, "aria-label": "Activity log" } });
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
      const failed = L.problems(now).find((p) => p.kind === "scan-error");
      scanError.hidden = !failed;
      if (failed && scanError.textContent !== failed.text) scanError.replaceChildren(el("span", { text: failed.text }));
      addresses.replaceChildren(
        ...(now.lanAddresses.length
          ? now.lanAddresses.map((ip) => el("li", { text: ip + ":" + pagePort() }))
          : [el("li", { class: "muted", text: "No network address found." })]),
      );
      version.textContent = "Pixel Pantry server, version " + now.version;
      tvApp.hidden = !now.tvAppVersion;
      tvApp.textContent = "TV app in this build: " + now.tvAppVersion;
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

// ---------- Library folders ----------

const CATEGORY_LABELS = { tv: "TV shows", anime: "Anime", movies: "Movies" };
const CATEGORY_CHOICES = [
  { value: "tv", label: "TV shows", hint: "Series with seasons", title: "Choose your TV shows folder" },
  { value: "anime", label: "Anime", hint: "Kept apart on the TV", title: "Choose your anime folder" },
  { value: "movies", label: "Movies", hint: "One film per file", title: "Choose your movies folder" },
];

/**
 * The folder browser: walk the computer's folders and choose one. Resolves the chosen folder's full path, or
 * null when the dialog was closed. Folder names come from the disk and are shown as text.
 */
function pickFolder({ title, confirmLabel = "Choose" }) {
  const d = makeDialog(title);
  d.dialog.classList.add("folder-dialog");
  const crumbs = el("nav", { class: "crumbs", attrs: { "aria-label": "Where you are" } });
  const problem = el("p", { class: "field-error", hidden: true, attrs: { role: "alert" } });
  const list = el("ul", { class: "folder-list", attrs: { "aria-label": "Folders here" } });
  const pasted = el("input", {
    class: "input",
    type: "text",
    placeholder: L.pathExample(state.status.platform),
    attrs: { "aria-label": "Folder path", autocomplete: "off", spellcheck: "false" },
  });
  const openPasted = () => {
    const path = L.cleanPath(pasted.value);
    if (path) load(path);
  };
  pasted.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    // Enter opens the path; it must not also close the dialog
    e.preventDefault();
    openPasted();
  });
  const pasteRow = el("div", { class: "paste-row", hidden: true }, [pasted, button("Open", openPasted, "secondary")]);
  const pasteToggle = button(
    "Or paste a path",
    () => {
      pasteRow.hidden = false;
      pasteToggle.hidden = true;
      pasted.focus();
    },
    "quiet",
  );
  const choose = button(confirmLabel, () => d.close(current.path));
  let current = { path: null, parent: null, folders: [] };

  const draw = () => {
    const steps = current.path ? L.pathCrumbs(current.path) : [];
    crumbs.replaceChildren(
      button("This computer", () => load(null), "quiet"),
      ...steps.flatMap((step, i) => [
        el("span", { class: "crumb-sep", text: "›", attrs: { "aria-hidden": "true" } }),
        i === steps.length - 1
          ? el("b", { text: step.name, attrs: { "aria-current": "location" } })
          : button(step.name, () => load(step.path), "quiet"),
      ]),
    );
    list.replaceChildren(
      ...(current.folders.length
        ? current.folders.map((f) =>
            el("li", {}, [el("button", { type: "button", class: "folder-row", text: f.name, on: { click: () => load(f.path) } })]),
          )
        : [el("li", { class: "muted folder-empty", text: "No folders inside this one." })]),
    );
    choose.textContent = current.path ? confirmLabel + " “" + L.folderName(current.path) + "”" : confirmLabel;
    lock(choose, current.path === null);
    // the row or crumb that was clicked is gone now: keep the keyboard inside the dialog, on the new list
    if (d.dialog.open && !d.dialog.contains(document.activeElement)) {
      (list.querySelector(".folder-row") || crumbs.querySelector("button")).focus();
    }
  };

  /** Lists `path` (null: the starting places). A folder that cannot be opened leaves the list as it was and says why. */
  async function load(path) {
    try {
      current = await api("folders" + (path === null ? "" : "?path=" + encodeURIComponent(path)));
      problem.hidden = true;
      draw();
    } catch (err) {
      problem.textContent = err.message;
      problem.hidden = false;
    }
  }

  d.body.append(crumbs, problem, list, pasteRow);
  d.foot.append(el("span", { class: "grow" }, [pasteToggle]), button("Cancel", () => d.close(null), "secondary"), choose);
  draw();
  d.open();
  load(null);
  return d.result;
}

/** Asks what kind of things a new folder holds. Resolves one of CATEGORY_CHOICES, or null. */
function pickCategory() {
  const d = makeDialog("What's in the folder?");
  d.body.append(
    el(
      "div",
      { class: "choices" },
      CATEGORY_CHOICES.map((c) =>
        el("button", { type: "button", class: "choice", on: { click: () => d.close(c) } }, [
          el("b", { text: c.label }),
          el("span", { text: c.hint }),
        ]),
      ),
    ),
    el("p", { class: "muted small", text: "Each folder holds one kind. The TV app lists TV shows, anime and movies apart." }),
  );
  d.foot.append(button("Cancel", () => d.close(null), "secondary"));
  d.open();
  return d.result;
}

/** Saves the whole folder list. Says `done` on success; on failure says why and changes nothing. */
async function saveLibraries(libraries, done, failed) {
  try {
    await api("config", {
      method: "PUT",
      body: { libraries: libraries.map((l) => (l.id ? { id: l.id, path: l.path, category: l.category } : { path: l.path, category: l.category })) },
    });
    toast(done);
  } catch (err) {
    toastError(failed, err);
  }
  await refreshStatus();
}

/**
 * The list of library folders with Add, Change location and Remove. Every change saves at once.
 * Only for use inside a view's render (it follows the status while that view is open). `extra`: more buttons
 * to stand beside "Add a folder".
 */
function folderEditor(extra = []) {
  const list = el("ul", { class: "folder-rows" });

  const add = button("Add a folder", async () => {
    const category = await pickCategory();
    if (!category) return;
    const path = await pickFolder({ title: category.title });
    if (!path) return;
    await saveLibraries(
      [...state.status.libraries, { path, category: category.value }],
      "Folder added. Checking for new files…",
      "Couldn't add that folder.",
    );
  });

  // set while a row's own action saves: the row it was clicked in is redrawn, and the keyboard goes to "Add a folder"
  let acting = false;
  const act = async (save) => {
    acting = true;
    try {
      await save();
    } finally {
      acting = false;
    }
  };

  const row = (lib) => {
    const others = () => state.status.libraries.filter((l) => l.id !== lib.id);
    const move = button(
      "Change location",
      async () => {
        const path = await pickFolder({ title: "Where is this folder now?" });
        if (!path) return;
        await act(() =>
          saveLibraries(
            state.status.libraries.map((l) => (l.id === lib.id ? { ...l, path } : l)),
            "Location changed. Checking for new files…",
            "Couldn't change the location.",
          ),
        );
      },
      "quiet",
    );
    move.setAttribute("aria-label", "Change location of " + lib.path);
    const remove = button(
      "Remove",
      async () => {
        const yes = await confirmDialog({
          title: "Remove " + lib.path + "?",
          body: "The files stay on your disk. They only leave the Pixel Pantry library.",
          confirmLabel: "Remove",
          danger: true,
        });
        if (yes) await act(() => saveLibraries(others(), "Folder removed.", "Couldn't remove that folder."));
      },
      "quiet",
    );
    remove.setAttribute("aria-label", "Remove " + lib.path);
    return el("li", { class: "folder" + (lib.found ? "" : " missing") }, [
      el("div", { class: "folder-main" }, [
        el("span", { class: "folder-path", text: lib.path }),
        el("span", { class: "folder-kind" }, [
          CATEGORY_LABELS[lib.category] || lib.category,
          lib.found ? null : el("span", { class: "danger-text", text: " – can't be found. Is the drive plugged in?" }),
        ]),
      ]),
      el("div", { class: "actions" }, [move, remove]),
    ]);
  };

  let drawn = null;
  const update = () => {
    const libs = state.status.libraries;
    // redraw only when the list itself changed, so focus on a row's button survives the status polls
    const key = JSON.stringify(libs);
    if (key === drawn) return;
    drawn = key;
    list.replaceChildren(
      ...(libs.length
        ? libs.map(row)
        : [el("li", { class: "muted", text: "No folders yet. Add the folder where your shows or movies are." })]),
    );
    if (acting && !document.querySelector("dialog[open]")) add.focus();
  };
  update();
  whileOpen(onStatus(update));
  return el("div", { class: "folder-editor" }, [list, el("div", { class: "actions" }, [add, ...extra])]);
}

defineView("folders", {
  render(container) {
    container.append(
      pageHead("Library folders", "Pixel Pantry shows what's in these folders, and nothing else on this computer."),
      folderEditor([rescanButton()]),
    );
  },
});

// ---------- Posters & subtitles ----------

/** A link that leaves the page: a new tab, and the other site learns nothing about this one. */
const outLink = (href, text) => el("a", { href, text, target: "_blank", rel: "noopener noreferrer" });

/**
 * A field for a secret the server keeps. A stored one comes back as the mask and is shown locked with "Change".
 * A key is typed as plain text, so a pasted one can be checked by eye; `hidden` is for a password, which is typed
 * as dots and never offered to, or filled in by, the browser's saved passwords.
 */
function secretField(id, label, { hidden = false } = {}) {
  const input = el("input", {
    class: "input",
    id,
    type: hidden ? "password" : "text",
    attrs: { autocomplete: hidden ? "new-password" : "off", spellcheck: "false" },
  });
  // whether the server holds a value for this field
  let stored = false;
  const change = button(
    "Change",
    () => {
      show("");
      input.placeholder = "Leave empty to remove it";
      input.focus();
    },
    "quiet",
  );
  function show(value) {
    const locked = value === L.MASK;
    input.value = value;
    input.readOnly = locked;
    change.hidden = !locked;
  }
  /** Shows what the server has: the mask for a stored secret, nothing otherwise. */
  function set(value) {
    stored = value === L.MASK;
    input.placeholder = "";
    show(value);
  }
  /** What saving sends for this field (see PantryLogic.secretUpdate). A key is trimmed, a password is not. */
  const update = () => L.secretUpdate(hidden ? input.value : input.value.trim(), stored);
  set("");
  const row = el("div", { class: "field" }, [
    el("label", { attrs: { for: id }, text: label }),
    el("div", { class: "with-action" }, [input, change]),
  ]);
  return { row, input, set, update };
}

/** A line under a form that says how the last save went. */
function formNote() {
  const note = el("p", { class: "small", hidden: true, attrs: { role: "status" } });
  const say = (text, tone = "muted") => {
    note.textContent = text;
    note.className = "small " + (tone === "danger" ? "danger-text" : tone === "ok" ? "ok-text" : "muted");
    note.hidden = !text;
  };
  return Object.assign(note, { say });
}

/** The TMDB key: how to get one, the field, "Check and save". The key is checked before it is saved. */
function tmdbKeyForm(onSaved = () => {}) {
  const key = secretField("tmdb-key", "Your TMDB key");
  const note = formNote();
  const save = button("Check and save", async () => {
    const value = key.update();
    key.input.removeAttribute("aria-invalid");
    if (value === undefined) {
      const same = key.input.value !== "";
      return void note.say(same ? "This key is already saved." : "Paste your key first.", same ? "muted" : "danger");
    }
    if (value === "") {
      try {
        await api("config", { method: "PUT", body: { tmdbApiKey: "" } });
      } catch (err) {
        return void toastError("Couldn't remove the key.", err);
      }
      key.set("");
      note.say("Key removed. Posters and descriptions are off until a new one is saved.");
      await refreshStatus();
      refreshUnmatched();
      return;
    }
    let result;
    try {
      result = (await api("tmdb/check", { method: "POST", body: { key: value } })).result;
    } catch (err) {
      return void toastError("Couldn't check the key.", err);
    }
    if (result === "rejected") {
      key.input.setAttribute("aria-invalid", "true");
      return void note.say("TMDB did not accept this key", "danger");
    }
    try {
      await api("config", { method: "PUT", body: { tmdbApiKey: value } });
    } catch (err) {
      return void toastError("Couldn't save the key.", err);
    }
    key.set(L.MASK);
    if (result === "ok") {
      note.say("");
      toast("Saved");
    } else note.say("Saved, but couldn't check it: no connection to TMDB");
    await refreshStatus();
    refreshUnmatched();
    onSaved();
  });
  api("config")
    .then((c) => key.set(c.tmdbApiKey))
    .catch((err) => toastError("Couldn't load the saved key.", err));
  return el("div", { class: "stack" }, [
    el("ol", { class: "steps-list" }, [
      el("li", {}, ["Make a free account at ", outLink("https://www.themoviedb.org/signup", "themoviedb.org"), "."]),
      el("li", {}, ["Open ", outLink("https://www.themoviedb.org/settings/api", "Settings, then API"), " and ask for a key for personal use."]),
      el("li", { text: "Copy the key it gives you and paste it here." }),
    ]),
    key.row,
    el("div", { class: "actions" }, [save]),
    note,
  ]);
}

/**
 * The OpenSubtitles account. Only what was changed is sent, so the stored key and password stay as they are.
 * `extra`: more buttons to stand beside "Save".
 */
function subtitlesForm(onSaved = () => {}, extra = []) {
  const key = secretField("os-key", "OpenSubtitles key");
  const username = el("input", { class: "input", id: "os-username", type: "text", attrs: { autocomplete: "off", spellcheck: "false" } });
  const password = secretField("os-password", "Password", { hidden: true });
  const note = formNote();
  const save = button("Save", async () => {
    const body = { username: username.value.trim() };
    const newKey = key.update();
    if (newKey !== undefined) body.apiKey = newKey;
    const newPassword = password.update();
    if (newPassword !== undefined) body.password = newPassword;
    try {
      await api("config", { method: "PUT", body: { opensubtitles: body } });
    } catch (err) {
      return void toastError("Couldn't save the subtitle settings.", err);
    }
    toast("Saved");
    await load();
    await refreshStatus();
    if (state.status.opensubtitlesConfigured) {
      note.say("");
      onSaved();
    } else note.say("Saved. Subtitle search turns on once a key is filled in.");
  });
  async function load() {
    const c = await api("config");
    key.set(c.opensubtitles.apiKey);
    username.value = c.opensubtitles.username;
    password.set(c.opensubtitles.password);
  }
  load().catch((err) => toastError("Couldn't load the subtitle settings.", err));
  return el("div", { class: "stack" }, [
    el("p", { class: "muted" }, [
      "Needs a free ",
      outLink("https://www.opensubtitles.com/consumers", "OpenSubtitles account"),
      ". Its key is on the same page, under API consumers.",
    ]),
    key.row,
    el("div", { class: "field" }, [el("label", { attrs: { for: "os-username" }, text: "Username" }), username]),
    password.row,
    el("div", { class: "actions" }, [save, ...extra]),
    note,
  ]);
}

defineView("services", {
  render(container) {
    const badge = () => el("span", { class: "state-badge" });
    const postersState = badge();
    const subtitlesState = badge();
    const paint = (node, on) => {
      node.textContent = on ? "On" : "Not set up";
      node.classList.toggle("on", on);
    };
    const update = () => {
      paint(postersState, state.status.tmdbConfigured);
      paint(subtitlesState, state.status.opensubtitlesConfigured);
    };
    container.append(
      pageHead("Posters & subtitles", "Two free services make the library look and work its best on the TV."),
      el("section", { class: "panel" }, [
        el("div", { class: "panel-title" }, [el("h2", { text: "Posters and descriptions" }), postersState]),
        el("p", {
          class: "muted",
          text: "TMDB is a free online catalogue of shows and movies. With a key from it, Pixel Pantry shows posters, descriptions and episode names on the TV.",
        }),
        tmdbKeyForm(),
      ]),
      el("section", { class: "panel" }, [
        el("div", { class: "panel-title" }, [el("h2", { text: "Subtitle search" }), subtitlesState]),
        el("p", { class: "muted", text: "With OpenSubtitles, the TV app can look for subtitles and download them with one button." }),
        subtitlesForm(),
      ]),
    );
    update();
    whileOpen(onStatus(update));
  },
});

// ---------- Needs a look ----------

const yearText = (year) => (year ? " (" + year + ")" : "");

/** A poster, or a plain tile with the title when there is none or it does not load. */
function posterBox(posterPath, title) {
  const tile = () => el("span", { class: "poster-tile", text: title });
  const url = L.posterUrl(posterPath);
  if (!url) return el("span", { class: "poster" }, [tile()]);
  const img = el("img", { src: url, alt: "", loading: "lazy", referrerPolicy: "no-referrer" });
  const box = el("span", { class: "poster" }, [img]);
  img.addEventListener("error", () => box.replaceChildren(tile()));
  return box;
}

/**
 * One title the scanner could not place, or was unsure about. `start()` runs its first search (the view calls it
 * when the card scrolls into sight); `done` turns true once the owner has picked.
 */
function reviewCard(entry) {
  const body = el("div", { class: "stack" });
  const card = { el: null, done: false, started: false, start };
  const where = [CATEGORY_LABELS[entry.category] || entry.category, entry.type === "show" ? plural(entry.fileCount, "file", "files") : null]
    .filter(Boolean)
    .join(", ");
  const heading = el("h2", { text: entry.parsedTitle, tabIndex: -1 });
  // what happened in the card, for a screen reader
  const said = el("p", { class: "sr-only", attrs: { role: "status" } });
  card.heading = heading;
  card.el = el("article", { class: "panel review-card" }, [
    el("header", {}, [heading, el("p", { class: "muted small", text: where })]),
    said,
    body,
  ]);

  /**
   * Shows new content in the card and says `spoken` to a screen reader. The control that was just used goes
   * away with the old content, so a keyboard that was in the card is put on the card's heading.
   */
  function fill(spoken, ...nodes) {
    const held = card.el.contains(document.activeElement);
    body.replaceChildren(...nodes);
    said.textContent = spoken;
    if (held && !card.el.contains(document.activeElement)) heading.focus({ preventScroll: true });
  }

  const query = el("input", { class: "input", type: "search", value: entry.parsedTitle, attrs: { "aria-label": "Search by another name" } });
  query.addEventListener("keydown", (e) => {
    if (e.key === "Enter") search(query.value);
  });
  const searchRow = el("div", { class: "paste-row" }, [query, button("Search", () => search(query.value), "secondary")]);

  async function choose(tmdbId, title, year) {
    const before = [...body.childNodes];
    fill("Saving…", el("p", { class: "muted", text: "Saving…" }));
    try {
      await api("match", { method: "POST", body: { type: entry.type, id: entry.id, tmdbId } });
    } catch (err) {
      fill("", ...before);
      return void toastError("Couldn't save that choice.", err);
    }
    card.done = true;
    fill(
      "Got it: " + title + yearText(year),
      el("p", {}, [
        el("span", { class: "ok-text", text: "Got it: " + title + yearText(year) }),
        el("span", { class: "muted", text: " Fetching its poster and details…" }),
      ]),
    );
    // the choice starts a check for new files, and the list is fetched again when that ends; a check so short
    // that it is already over would never be seen ending, so fetch the list now
    await refreshStatus();
    if (!L.scanning(state.status)) refreshUnmatched();
  }

  function candidate(r) {
    const different = r.originalTitle && r.originalTitle !== r.title;
    return el("button", { type: "button", class: "candidate", on: { click: () => choose(r.id, r.title, r.year) } }, [
      posterBox(r.posterPath, r.title),
      el("b", { text: r.title }),
      different ? el("span", { class: "muted small", text: r.originalTitle }) : null,
      el("span", { class: "muted small", text: r.year ? String(r.year) : "Year unknown" }),
    ]);
  }

  async function search(text) {
    const q = String(text).trim();
    if (!q) return;
    card.started = true;
    fill("Looking up " + q, el("p", { class: "muted", text: "Looking up “" + q + "”…" }));
    let results;
    try {
      results = await api("tmdb/search?" + new URLSearchParams({ type: entry.type === "show" ? "tv" : "movie", q }));
    } catch (err) {
      query.value = q;
      return void fill(
        "Couldn't look that up.",
        el("p", { class: "danger-text", text: "Couldn't look that up. " + err.message }),
        searchRow,
      );
    }
    query.value = q;
    if (!results.length) {
      return void fill(
        "No results for " + q,
        el("p", { text: "TMDB has nothing called “" + q + "”. Try a shorter or different name." }),
        searchRow,
      );
    }
    // the five likeliest first; "None of these" brings the rest TMDB sent, and a field to search by another name
    const grid = el("div", { class: "candidates" }, results.slice(0, 5).map(candidate));
    const other = button(
      "None of these",
      () => {
        grid.append(...results.slice(5).map(candidate));
        other.replaceWith(searchRow);
        query.focus();
        query.select();
      },
      "quiet",
    );
    fill(plural(Math.min(results.length, 5), "result", "results") + " for " + q, el("p", { text: "Which one is it?" }), grid, el("div", {}, [other]));
  }

  function guess() {
    card.started = true;
    const name = entry.matchedTitle + yearText(entry.year);
    fill(
      "",
      el("div", { class: "guess" }, [
        posterBox(entry.posterPath, entry.matchedTitle),
        el("div", { class: "stack" }, [
          el("p", {}, [el("b", { text: "Is this " + name + "?" })]),
          el("p", { class: "muted", text: "It's the best match TMDB had, but Pixel Pantry wasn't sure." }),
          el("div", { class: "actions" }, [
            button("Yes, keep it", () => choose(entry.tmdbId, entry.matchedTitle, entry.year)),
            button("No, show others", () => search(entry.parsedTitle), "secondary"),
          ]),
        ]),
      ]),
    );
  }

  function start() {
    if (card.started) return;
    search(entry.parsedTitle);
  }

  // a guess needs no lookup, so it is there at once; a search waits for start(), and until then the card keeps
  // the room its results will take, so that only the cards really in sight get started
  if (entry.lowConfidence) guess();
  else body.append(el("p", { class: "muted review-wait", text: "…" }));
  return card;
}

defineView("review", {
  render(container) {
    const headline = el("h1", { tabIndex: -1 });
    const lead = el("p", { class: "lead" });
    const setup = el("div", { class: "notice", hidden: true }, [
      el("span", { text: "Posters and descriptions are not set up, so Pixel Pantry can't look titles up yet." }),
      el("a", { class: "btn", href: "#/services", text: "Set up posters" }),
    ]);
    const list = el("div", { class: "stack review-list" });
    container.append(el("header", { class: "head" }, [headline, lead]), setup, list);

    const cards = new Map();
    const watcher = new IntersectionObserver((seen) => {
      for (const s of seen) {
        if (!s.isIntersecting) continue;
        watcher.unobserve(s.target);
        for (const c of cards.values()) if (c.el === s.target) c.start();
      }
    });
    whileOpen(() => watcher.disconnect());

    const sync = () => {
      const focused = [...cards.entries()].find(([, c]) => c.el.contains(document.activeElement));
      const ready = state.status.tmdbConfigured;
      const entries = L.reviewList(state.unmatched, state.status);
      const total = entries.length;
      // "recognised" is only true once there is a key and the files have been gone through
      const [title, text] = !ready
        ? ["Nothing to look at yet", ""]
        : total > 0
          ? [
              plural(total, "title needs a look", "titles need a look"),
              "Pixel Pantry couldn't tell for sure which show or movie these are. Pick the right one and it gets its poster on the TV.",
            ]
          : L.scanning(state.status)
            ? ["Checking your files…", "Anything Pixel Pantry can't recognise will show up here."]
            : ["Everything is recognised.", "Every show and movie in your folders has its poster and details."];
      headline.textContent = title;
      lead.textContent = text;
      lead.hidden = !text;
      setup.hidden = ready;

      const present = new Set();
      for (const entry of entries) {
        const key = entry.type + ":" + entry.id;
        const signature = JSON.stringify(entry);
        present.add(key);
        const have = cards.get(key);
        // an open card the owner may be searching in is left alone; a picked one that is still listed starts over
        if (have && have.signature === signature && !have.done) continue;
        const card = Object.assign(reviewCard(entry), { signature });
        if (have) have.el.replaceWith(card.el);
        else list.append(card.el);
        cards.set(key, card);
        watcher.observe(card.el);
      }
      for (const [key, card] of cards) {
        if (present.has(key)) continue;
        watcher.unobserve(card.el);
        card.el.remove();
        cards.delete(key);
      }
      // the card the keyboard was in was replaced or is gone: put it on what took its place, or on the page's heading
      if (focused && !focused[1].el.isConnected) {
        const next = cards.get(focused[0]);
        (next ? next.heading : headline).focus({ preventScroll: true });
      }
    };
    sync();
    whileOpen(onUnmatched(sync));
    whileOpen(onStatus(sync));
    refreshUnmatched();
  },
});

// ---------- Missing episodes ----------

defineView("missing", {
  render(container) {
    const when = el("span", { class: "muted" });
    const check = button("Check now", async () => {
      try {
        await api("missing/check", { method: "POST" });
      } catch (err) {
        return void toastError("Couldn't start the check.", err);
      }
      await refreshMissing();
    });
    const error = el("div", { class: "notice bad", hidden: true, attrs: { role: "status" } }, [el("span")]);
    const list = el("div", { class: "stack" });
    const ignoredSummary = el("summary");
    const ignoredList = el("ul", { class: "title-list" });
    const ignored = el("details", { class: "panel ignored-shows", hidden: true }, [ignoredSummary, ignoredList]);
    container.append(
      pageHead(
        "Missing episodes",
        "What has aired and is not on this computer. Episodes you watched and deleted, and seasons from before you started, are left out.",
      ),
      el("div", { class: "actions" }, [when, check]),
      error,
      list,
      ignored,
    );

    const setIgnored = async (id, value) => {
      try {
        await api("missing/shows/" + id, { method: "PUT", body: { ignored: value } });
      } catch (err) {
        return void toastError(value ? "Couldn't ignore that show." : "Couldn't bring that show back.", err);
      }
      await refreshMissing();
    };

    const showPanel = (show) =>
      el("section", { class: "panel missing-show" }, [
        el("div", { class: "panel-title" }, [
          el("h2", { text: show.title }),
          el("span", { class: "muted", text: L.missingCountLabel(show.count) }),
        ]),
        el("p", {}, [
          el("b", { class: "ranges", text: show.ranges.join(", ") }),
          el("span", { class: "muted", text: "  " + L.missingAiredLabel(show) }),
        ]),
        el("div", { class: "actions" }, [
          button(
            "Copy",
            async () => {
              try {
                await navigator.clipboard.writeText(L.missingCopyText(show));
                toast("Copied");
              } catch (err) {
                toastError("Couldn't copy.", err);
              }
            },
            "secondary",
          ),
          button("Ignore", () => setIgnored(show.id, true), "secondary"),
        ]),
      ]);

    let timer = null;
    const update = () => {
      const report = state.missing;
      if (!report) return;
      const checking = report.state === "checking";
      when.textContent = report.checkedAt === null ? "Not checked since the server started." : "Last checked " + L.relativeTime(report.checkedAt, Date.now()) + ".";
      check.textContent = checking ? "Checking…" : "Check now";
      lock(check, checking);
      error.hidden = !report.error;
      if (report.error) {
        error.firstChild.textContent = "Couldn't reach TMDB for the last check: " + report.error + ". The list below is from the check before.";
      }
      list.replaceChildren(...(report.shows.length ? report.shows.map(showPanel) : [el("p", { class: "muted", text: "Nothing is missing." })]));
      ignored.hidden = report.ignored.length === 0;
      ignoredSummary.textContent = "Ignored shows (" + report.ignored.length + ")";
      ignoredList.replaceChildren(
        ...report.ignored.map((s) =>
          el("li", { class: "with-action" }, [el("span", { text: s.title }), button("Watch again", () => setIgnored(s.id, false), "secondary")]),
        ),
      );
      // while a check runs the report is read again every few seconds, until it is idle
      if (checking && timer === null) timer = setInterval(refreshMissing, 5000);
      if (!checking && timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };
    update();
    whileOpen(onMissing(update));
    whileOpen(() => clearInterval(timer));
    refreshMissing();
  },
});

// ---------- Setup ----------

const SETUP_STEPS = [
  { name: "folders", title: "Choose your folders" },
  { name: "posters", title: "Turn on posters and descriptions" },
  { name: "tv", title: "Connect your TV" },
  { name: "subtitles", title: "Subtitle search (optional)" },
];

/** Setup is over, for good: the server records it, and the page goes Home. */
async function finishSetup() {
  try {
    await api("setup/done", { method: "POST" });
  } catch (err) {
    return void toastError("Couldn't finish setup.", err);
  }
  await refreshStatus();
  go("home");
}

defineView("setup", {
  render(container) {
    // a step the owner opened with "Edit"; null: the first unfinished one. Lasts until the view is left.
    let choice = null;
    let shown = null;
    const open = (name) => {
      choice = name;
      update();
    };
    const backToNext = () => open(null);
    const firstThree = () => {
      const steps = L.setupSteps(state.status);
      return steps.folders && steps.posters && steps.tv;
    };

    const progressText = el("p", { class: "lead" });
    const fill = el("i");
    const bar = el(
      "div",
      { class: "meter setup-meter", attrs: { role: "progressbar", "aria-label": "Setup progress", "aria-valuemin": 0, "aria-valuemax": 4 } },
      [fill],
    );

    const pin = pinBlock(state.status.pairingPin);
    const address = el("p", { class: "muted small" });
    const how = (title, text) => el("li", {}, [el("b", { text: title }), el("span", { text })]);
    const skip = button("Skip for now", finishSetup, "secondary");

    const bodies = {
      folders: [
        el("p", {
          class: "muted",
          text: "Show Pixel Pantry where your shows and movies are. It only reads these folders: nothing in them is moved or changed.",
        }),
        folderEditor(),
      ],
      posters: [
        el("p", {
          class: "muted",
          text: "TMDB is a free online catalogue of shows and movies. With a key from it, Pixel Pantry shows posters, descriptions and episode names on the TV.",
        }),
        tmdbKeyForm(backToNext),
      ],
      tv: [
        el("ol", { class: "how" }, [
          how("Open the app", "Start Pixel Pantry on your TV."),
          how("It finds this computer", "The TV and this computer need to be on the same home network."),
          how("Type the code", "Use the TV remote. You only do it once."),
        ]),
        pin,
        address,
      ],
      subtitles: [
        el("p", {
          class: "muted",
          text: "With a free OpenSubtitles account, the TV app can look for subtitles and download them with one button. You can also turn this on later.",
        }),
        subtitlesForm(() => (firstThree() ? finishSetup() : backToNext()), [skip]),
      ],
    };

    const steps = SETUP_STEPS.map((step, i) => {
      const mark = el("span", { class: "step-mark", attrs: { "aria-hidden": "true" } });
      const title = el("h2", { text: step.title, tabIndex: -1 });
      const summary = el("p", { class: "muted small" });
      // for a screen reader: which step a button belongs to, and whether the step is done
      const done = el("span", { class: "sr-only" });
      title.append(done);
      const edit = button("Edit", () => open(step.name), "quiet");
      edit.setAttribute("aria-label", "Edit: " + step.title);
      const close = button("Close", backToNext, "quiet");
      close.setAttribute("aria-label", "Close: " + step.title);
      const body = el("div", { class: "step-body stack" }, bodies[step.name]);
      const li = el("li", { class: "step" }, [
        el("div", { class: "step-head" }, [mark, el("div", { class: "step-title" }, [title, summary]), edit, close]),
        body,
      ]);
      return { ...step, number: i + 1, li, mark, title, done, summary, edit, close, body };
    });

    container.append(
      el("header", { class: "head" }, [el("h1", { text: "Let's stock your pantry" }), progressText, bar]),
      el("ol", { class: "setup-steps" }, steps.map((s) => s.li)),
      el("p", { class: "small setup-skip" }, [
        button("Skip setup", finishSetup, "quiet"),
        el("span", { class: "muted", text: " Everything here is also in the menu, for later." }),
      ]),
    );

    function update() {
      const s = state.status;
      const done = L.setupSteps(s);
      const next = L.openStep(done);
      if (choice === next) choice = null;
      const current = choice || next;
      const count = Object.values(done).filter(Boolean).length;
      progressText.textContent = count + " of 4 steps done";
      fill.style.width = count * 25 + "%";
      bar.setAttribute("aria-valuenow", count);

      for (const step of steps) {
        const isOpen = step.name === current;
        const isDone = done[step.name];
        step.li.dataset.state = isOpen ? "open" : isDone ? "done" : "todo";
        step.mark.textContent = isDone ? "✓" : String(step.number);
        setText(step.done, isDone ? ", done" : "");
        if (isOpen) step.li.setAttribute("aria-current", "step");
        else step.li.removeAttribute("aria-current");
        step.summary.textContent = isDone ? L.setupSummary(step.name, s) : "";
        step.summary.hidden = !isDone || isOpen;
        step.body.hidden = !isOpen;
        step.edit.hidden = !isDone || isOpen;
        step.close.hidden = !(isOpen && choice !== null);
      }

      pin.update(s.pairingPin);
      address.textContent = s.lanAddresses.length
        ? "If the TV doesn't find this computer by itself, type this address on the TV: " + s.lanAddresses[0] + ":" + pagePort()
        : "This computer has no network address right now, so a TV can't reach it.";
      skip.hidden = !(done.folders && done.posters && done.tv);
      skip.textContent = done.subtitles ? "Finish setup" : "Skip for now";

      // while the TV step is open the page asks often, so the step ticks by itself soon after the TV pairs
      const waiting = current === "tv" && !done.tv;
      if (waiting && !fastPoll) setTimeout(refreshStatus, 0);
      fastPoll = waiting;

      // another step opened: put the keyboard and a screen reader at its start, unless a dialog has them
      if (shown !== null && shown !== current && !document.querySelector("dialog[open]")) {
        steps.find((step) => step.name === current).title.focus({ preventScroll: true });
      }
      shown = current;
    }
    update();
    whileOpen(onStatus(update));
  },
  leave() {
    fastPoll = false;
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
  refreshMissing();
}
start();
