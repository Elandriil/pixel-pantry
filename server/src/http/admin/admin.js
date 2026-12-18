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
