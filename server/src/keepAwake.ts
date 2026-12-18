import { dlopen, FFIType } from "bun:ffi";
import type { Logger } from "./log";

/** How long after the last request from the paired TV the PC is kept awake. */
export const KEEP_AWAKE_WINDOW_MS = 15 * 60_000;
export const WINDOWS_RESET_MS = 30_000;
export const ES_SYSTEM_REQUIRED = 0x00000001;

/** Holds off system sleep. Both calls are idempotent. */
export interface AwakeBackend { hold(): void; release(): void; }

export interface KeepAwakeOptions {
  backend: AwakeBackend;
  enabled: () => boolean;                               // the keepAwake setting
  now?: () => number;                                   // default Date.now
  setTimer?: (fn: () => void, ms: number) => unknown;   // default setTimeout, unref'd
  clearTimer?: (t: unknown) => void;                    // default clearTimeout
}

const defaultSetTimeout = (fn: () => void, ms: number): unknown => {
  const t = setTimeout(fn, ms);
  t.unref();
  return t;
};

/** Hold while enabled, not stopped, and (a stream is open, or the last activity is younger than the window). */
export class KeepAwake {
  private backend: AwakeBackend;
  private enabled: () => boolean;
  private now: () => number;
  private setTimer: (fn: () => void, ms: number) => unknown;
  private clearTimer: (t: unknown) => void;
  private lastActivity: number | null = null;
  private streams = 0;
  private stopped = false;
  private held = false;
  private timer: unknown = undefined;

  constructor(opts: KeepAwakeOptions) {
    this.backend = opts.backend;
    this.enabled = opts.enabled;
    this.now = opts.now ?? Date.now;
    this.setTimer = opts.setTimer ?? defaultSetTimeout;
    this.clearTimer = opts.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  }

  /** A request with the paired TV's token arrived. */
  activity(): void {
    if (this.stopped) return;
    this.lastActivity = this.now();
    this.evaluate();
  }

  /** A stream response started. The returned function ends it; calling it again does nothing. */
  streamOpened(): () => void {
    if (this.stopped) return () => {};
    this.streams++;
    this.evaluate();
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      this.streams--;
      this.evaluate();
    };
  }

  /** Re-evaluates now, e.g. after the setting changed. */
  refresh(): void {
    this.evaluate();
  }

  /** Releases for good; later calls do nothing. */
  stop(): void {
    this.stopped = true;
    this.evaluate();
  }

  holding(): boolean {
    return this.held;
  }

  private evaluate(): void {
    this.cancelTimer();
    let want = false;
    let windowEndsIn = 0;
    try {
      if (!this.stopped && this.enabled()) {
        if (this.streams > 0) want = true;
        else if (this.lastActivity !== null) {
          windowEndsIn = this.lastActivity + KEEP_AWAKE_WINDOW_MS - this.now();
          want = windowEndsIn > 0;
        }
      }
    } catch {}
    if (want !== this.held) {
      this.held = want;
      try { want ? this.backend.hold() : this.backend.release(); } catch {}
    }
    if (want && this.streams === 0) {
      try { this.timer = this.setTimer(() => { this.timer = undefined; this.evaluate(); }, windowEndsIn); } catch {}
    }
  }

  private cancelTimer(): void {
    if (this.timer === undefined) return;
    const t = this.timer;
    this.timer = undefined;
    try { this.clearTimer(t); } catch {}
  }
}

/**
 * hold(): calls `reset` now and every WINDOWS_RESET_MS until release(). Both are idempotent. A throwing `reset`
 * is passed to `onError` the first time only and never rethrown; the ticking goes on.
 */
export function windowsBackend(reset: () => void, opts: {
  setTimer?: (fn: () => void, ms: number) => unknown;   // default setInterval, unref'd
  clearTimer?: (t: unknown) => void;                    // default clearInterval
  onError?: (err: unknown) => void;
} = {}): AwakeBackend {
  const setTimer = opts.setTimer ?? ((fn: () => void, ms: number): unknown => {
    const t = setInterval(fn, ms);
    t.unref();
    return t;
  });
  const clearTimer = opts.clearTimer ?? ((t: unknown) => clearInterval(t as ReturnType<typeof setInterval>));
  let timer: unknown = undefined;
  let reported = false;
  const safeReset = () => {
    try { reset(); } catch (err) {
      if (reported) return;
      reported = true;
      try { opts.onError?.(err); } catch {}
    }
  };
  return {
    hold() {
      if (timer !== undefined) return;
      safeReset();
      try { timer = setTimer(safeReset, WINDOWS_RESET_MS); } catch (err) {
        try { opts.onError?.(err); } catch {}
      }
    },
    release() {
      if (timer === undefined) return;
      const t = timer;
      timer = undefined;
      try { clearTimer(t); } catch {}
    },
  };
}

/** SetThreadExecutionState returns the previous state, and 0 means it failed: that becomes a throw. */
export function checkedReset(call: () => number): () => void {
  return () => {
    if (call() === 0) throw new Error("SetThreadExecutionState returned 0");
  };
}

/** `SetThreadExecutionState(ES_SYSTEM_REQUIRED)` in kernel32.dll through bun:ffi; null when it cannot be opened. */
export function kernel32Reset(): (() => void) | null {
  if (process.platform !== "win32") return null;
  try {
    const lib = dlopen("kernel32.dll", { SetThreadExecutionState: { args: [FFIType.u32], returns: FFIType.u32 } });
    return checkedReset(() => lib.symbols.SetThreadExecutionState(ES_SYSTEM_REQUIRED));
  } catch {
    return null;
  }
}

/** The backend for this platform, or null where there is none (everything but Windows for now). */
export function backendFor(platform: string, _pid: number, log?: Pick<Logger, "warn">): AwakeBackend | null {
  if (platform === "win32") {
    const reset = kernel32Reset();
    if (!reset) {
      log?.warn("keep-awake: kernel32.dll could not be opened; the PC will not be kept awake");
      return null;
    }
    let warned = false;
    return windowsBackend(reset, {
      onError: (err) => {
        if (warned) return;
        warned = true;
        log?.warn("keep-awake: SetThreadExecutionState failed", { error: String(err) });
      },
    });
  }
  return null;
}
