import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Logger } from "../src/log";
import { backendFor, checkedReset, KEEP_AWAKE_WINDOW_MS, KeepAwake, windowsBackend } from "../src/keepAwake";
import { tmpDir } from "./helpers";

function rig(enabled = true) {
  let t = 1_000_000;
  let on = enabled;
  const calls: string[] = [];
  const timers: { fn: () => void; at: number }[] = [];
  const ka = new KeepAwake({
    backend: { hold: () => calls.push("hold"), release: () => calls.push("release") },
    enabled: () => on,
    now: () => t,
    setTimer: (fn, ms) => { const x = { fn, at: t + ms }; timers.push(x); return x; },
    clearTimer: (x) => { const i = timers.indexOf(x as never); if (i >= 0) timers.splice(i, 1); },
  });
  /** Moves the clock and fires due timers in order. */
  const advance = (ms: number) => {
    const end = t + ms;
    for (;;) {
      const due = timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      timers.splice(timers.indexOf(due), 1);
      t = due.at;
      due.fn();
    }
    t = end;
  };
  return { ka, calls, advance, setEnabled: (v: boolean) => { on = v; } };
}

test("activity holds for 15 minutes after the last request", () => {
  const { ka, calls, advance } = rig();
  expect(ka.holding()).toBe(false);
  ka.activity();
  expect(ka.holding()).toBe(true);
  advance(10 * 60_000);
  ka.activity(); // extends
  advance(KEEP_AWAKE_WINDOW_MS - 1);
  expect(ka.holding()).toBe(true);
  advance(1);
  expect(ka.holding()).toBe(false);
  expect(calls).toEqual(["hold", "release"]);
});

test("an open stream holds past the window and its end starts nothing new", () => {
  const { ka, calls, advance } = rig();
  ka.activity();
  const close = ka.streamOpened();
  advance(3 * KEEP_AWAKE_WINDOW_MS);
  expect(ka.holding()).toBe(true);
  close();
  close(); // a second call must not count twice
  expect(ka.holding()).toBe(false);
  expect(calls).toEqual(["hold", "release"]);
});

test("two streams: held until both have ended", () => {
  const { ka, advance } = rig();
  const a = ka.streamOpened();
  const b = ka.streamOpened();
  advance(2 * KEEP_AWAKE_WINDOW_MS);
  a(); a();
  expect(ka.holding()).toBe(true);
  b();
  expect(ka.holding()).toBe(false);
});

test("the setting: off never holds, turning it off releases at once, turning it on within the window holds", () => {
  const { ka, calls, setEnabled } = rig(false);
  ka.activity();
  expect(calls).toEqual([]);
  setEnabled(true); ka.refresh();
  expect(calls).toEqual(["hold"]);
  setEnabled(false); ka.refresh();
  expect(calls).toEqual(["hold", "release"]);
});

test("stop releases and nothing holds afterwards", () => {
  const { ka, calls } = rig();
  ka.activity();
  ka.stop();
  ka.activity();
  ka.streamOpened();
  expect(calls).toEqual(["hold", "release"]);
  expect(ka.holding()).toBe(false);
});

function windowsRig(reset: () => void) {
  const fns: (() => void)[] = [];
  let cleared = 0;
  let timersStarted = 0;
  const errors: unknown[] = [];
  const b = windowsBackend(reset, {
    setTimer: (fn) => { timersStarted++; fns.push(fn); return fns.length; },
    clearTimer: () => { cleared++; },
    onError: (e) => errors.push(e),
  });
  return { b, tick: () => fns[fns.length - 1]!(), errors, cleared: () => cleared, timersStarted: () => timersStarted };
}

test("windowsBackend resets at once and on every tick until released", () => {
  let resets = 0;
  const { b, tick, cleared, timersStarted } = windowsRig(() => { resets++; });
  b.hold(); expect(resets).toBe(1);
  tick(); tick(); expect(resets).toBe(3);
  b.release(); expect(cleared()).toBe(1);
  b.hold(); b.hold(); expect(resets).toBe(4); expect(timersStarted()).toBe(2); // second hold of a pair does nothing
  b.release(); b.release(); expect(cleared()).toBe(2);
});

test("a failing reset is reported once and never thrown", () => {
  const { b, tick, errors } = windowsRig(() => { throw new Error("boom"); });
  expect(() => b.hold()).not.toThrow();
  expect(() => { tick(); tick(); tick(); }).not.toThrow();
  expect(errors.length).toBe(1);
  expect((errors[0] as Error).message).toBe("boom");
});

test("backendFor: Windows gets a backend only when kernel32 can be opened", () => {
  const file = join(tmpDir(), "logs", "server.log");
  const log = new Logger(file);
  const warnings = () => (readFileSync(file, { encoding: "utf8", flag: "a+" }).match(/ WARN /g) ?? []).length;
  expect(backendFor("linux", 1)).toBeNull();
  expect(backendFor("darwin", 1)).toBeNull();
  expect(warnings()).toBe(0);
  // This test runs on a Mac or Linux box: kernel32.dll is not there.
  expect(backendFor("win32", 1, log)).toBeNull();
  expect(warnings()).toBe(1);
});

test("checkedReset: a 0 return is a failure, anything else is fine", () => {
  expect(() => checkedReset(() => 0)()).toThrow("SetThreadExecutionState");
  expect(() => checkedReset(() => 0x80000000)()).not.toThrow();
});

test("a call that always returns 0 is reported once through windowsBackend", () => {
  const { b, tick, errors } = windowsRig(checkedReset(() => 0));
  expect(() => b.hold()).not.toThrow();
  expect(() => { tick(); tick(); tick(); }).not.toThrow();
  expect(errors.length).toBe(1);
  expect((errors[0] as Error).message).toContain("SetThreadExecutionState");
});
