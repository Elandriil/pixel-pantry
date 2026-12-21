import { describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { buildApp } from "../../src/http/app";
import type { Deps } from "../../src/http/deps";
import { ImageStore } from "../../src/metadata/images";
import type { FetchFn } from "../../src/types";
import { tmpDir } from "../helpers";
import { makeDeps, seedMovie, raw } from "./helpers";

const SIZE = 10_000;
const bytes = new Uint8Array(SIZE).map((_, i) => (i * 7 + 3) % 256);

function setup(ext = "mkv", write: boolean | Uint8Array = true, overrides: Partial<Deps> = {}) {
  const deps = makeDeps(overrides);
  const id = seedMovie(deps.repo, "Clip");
  if (ext !== "mkv") {
    deps.db.query("UPDATE files SET rel_path = ? WHERE item_id = ?").run(`movies/Clip.${ext}`, id);
  }
  if (write) {
    const path = join(deps.mediaRoot, `movies/Clip.${ext}`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, write === true ? bytes : write);
  }
  return { deps, id, app: buildApp(deps) };
}

const get = (app: ReturnType<typeof setup>["app"], id: number, range?: string, method = "GET") =>
  raw(app, `/api/items/${id}/stream`, { method, headers: range ? { Range: range } : {} });

describe("GET /api/items/:id/stream", () => {
  test("full file without Range", async () => {
    const { app, id } = setup();
    const res = await get(app, id);
    expect(res.status).toBe(200);
    expect(res.headers.get("Accept-Ranges")).toBe("bytes");
    expect(res.headers.get("Content-Type")).toBe("video/x-matroska");
    expect(res.headers.get("Content-Length")).toBe("10000");
    expect(res.headers.get("Cache-Control")).toBe("no-cache");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);
  });

  test("Content-Type by extension", async () => {
    const types = [
      ["mp4", "video/mp4"], ["m4v", "video/mp4"], ["webm", "video/webm"], ["ts", "video/mp2t"],
      ["avi", "video/x-msvideo"], ["mov", "video/quicktime"], ["wmv", "application/octet-stream"],
    ];
    for (const [ext, type] of types) {
      const { app, id } = setup(ext);
      expect((await get(app, id)).headers.get("Content-Type")).toBe(type!);
    }
  });

  test("bytes=0-999 -> 206", async () => {
    const { app, id } = setup();
    const res = await get(app, id, "bytes=0-999");
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe("bytes 0-999/10000");
    expect(res.headers.get("Content-Length")).toBe("1000");
    expect(res.headers.get("Accept-Ranges")).toBe("bytes");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes.slice(0, 1000));
  });

  test("open end clamps to size-1", async () => {
    const { app, id } = setup();
    const res = await get(app, id, "bytes=1000-");
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe("bytes 1000-9999/10000");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes.slice(1000));
  });

  test("end past EOF clamps", async () => {
    const { app, id } = setup();
    const res = await get(app, id, "bytes=0-999999999");
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe("bytes 0-9999/10000");
    expect(res.headers.get("Content-Length")).toBe("10000");
  });

  test("start past EOF -> 416", async () => {
    const { app, id } = setup();
    const res = await get(app, id, "bytes=999999999-");
    expect(res.status).toBe(416);
    expect(res.headers.get("Content-Range")).toBe("bytes */10000");
  });

  test("start > end -> 416; zero-length suffix -> 416", async () => {
    const { app, id } = setup();
    for (const r of ["bytes=500-100", "bytes=-0"]) {
      const res = await get(app, id, r);
      expect(res.status).toBe(416);
      expect(res.headers.get("Content-Range")).toBe("bytes */10000");
    }
  });

  test("suffix range serves the last n bytes", async () => {
    const { app, id } = setup();
    const res = await get(app, id, "bytes=-500");
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe("bytes 9500-9999/10000");
    expect(res.headers.get("Content-Length")).toBe("500");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes.slice(9500));
    const big = await get(app, id, "bytes=-999999");
    expect(big.headers.get("Content-Range")).toBe("bytes 0-9999/10000");
  });

  test("multiple ranges serve the first", async () => {
    const { app, id } = setup();
    const res = await get(app, id, "bytes=0-9, 20-29");
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe("bytes 0-9/10000");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes.slice(0, 10));
  });

  test("malformed Range is ignored (full 200)", async () => {
    const { app, id } = setup();
    const res = await get(app, id, "items=0-5");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Length")).toBe("10000");
  });

  test("HEAD returns headers and no body", async () => {
    const { app, id } = setup();
    const res = await get(app, id, undefined, "HEAD");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Length")).toBe("10000");
    expect(res.headers.get("Accept-Ranges")).toBe("bytes");
    expect((await res.arrayBuffer()).byteLength).toBe(0);

    const ranged = await get(app, id, "bytes=0-99", "HEAD");
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get("Content-Range")).toBe("bytes 0-99/10000");
    expect((await ranged.arrayBuffer()).byteLength).toBe(0);
  });

  test("404 when file missing on disk, item missing, or id invalid", async () => {
    const { app, id } = setup("mkv", false);
    expect((await get(app, id)).status).toBe(404);
    expect((await get(app, 9999)).status).toBe(404);
    expect((await raw(app, "/api/items/abc/stream")).status).toBe(400);
  });
});

/** A fake keep-awake tracker that counts every end call, and notes an end that came before its open. */
function counting() {
  let opened = 0;
  let closed = 0;
  let overrun = false;
  return {
    keepAwake: {
      activity() {},
      holding: () => opened > closed,
      streamOpened: () => {
        opened++;
        return () => {
          closed++;
          if (closed > opened) overrun = true;
        };
      },
    },
    counts: () => ({ opened, closed, overrun }),
  };
}

/** Waits (at most `ms`) for `cond`: a stream's `close` comes a few ticks after its last read. */
async function until(cond: () => boolean, ms = 2000) {
  const deadline = Date.now() + ms;
  while (!cond() && Date.now() < deadline) await Bun.sleep(5);
}

/** Three 1 MB read chunks and a bit. */
const BIG = new Uint8Array(3 * (1 << 20) + 123).map((_, i) => (i * 13 + 5) % 256);

describe("stream responses and keep-awake", () => {
  test("a stream that is read to the end is opened and closed once", async () => {
    const { keepAwake, counts } = counting();
    const { app, id } = setup("mkv", BIG, { keepAwake });
    const res = await get(app, id);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(BIG);
    await until(() => counts().closed > 0);
    expect(counts()).toEqual({ opened: 1, closed: 1, overrun: false });
  });

  test("a stream the TV abandons is closed once", async () => {
    const { keepAwake, counts } = counting();
    const { app, id } = setup("mkv", BIG, { keepAwake });
    const reader = (await get(app, id)).body!.getReader();
    expect((await reader.read()).done).toBe(false);
    expect(counts()).toEqual({ opened: 1, closed: 0, overrun: false });
    await reader.cancel();
    await until(() => counts().closed > 0);
    expect(counts()).toEqual({ opened: 1, closed: 1, overrun: false });
  });

  test("a stream whose file disappears mid-way is closed once", async () => {
    const { keepAwake, counts } = counting();
    const { app, id, deps } = setup("mkv", BIG, { keepAwake });
    const path = join(deps.mediaRoot, "movies/Clip.mkv");
    const reader = (await get(app, id)).body!.getReader();
    expect((await reader.read()).done).toBe(false);
    truncateSync(path, 0);
    try {
      while (!(await reader.read()).done);
    } catch {}
    await until(() => counts().closed > 0);
    expect(counts()).toEqual({ opened: 1, closed: 1, overrun: false });

    // gone between the answer and the first read: the open fails, and that ends it too
    writeFileSync(path, BIG);
    const res = await get(app, id);
    expect(res.status).toBe(200);
    rmSync(path);
    await expect(res.arrayBuffer()).rejects.toThrow();
    await until(() => counts().closed > 1);
    expect(counts()).toEqual({ opened: 2, closed: 2, overrun: false });
  });

  test("HEAD, an unsatisfiable range and a missing file open nothing", async () => {
    const { keepAwake, counts } = counting();
    const { app, id } = setup("mkv", true, { keepAwake });
    expect((await get(app, id, undefined, "HEAD")).status).toBe(200);
    expect((await get(app, id, "bytes=99999-")).status).toBe(416);
    const missing = setup("mkv", false, { keepAwake });
    expect((await get(missing.app, missing.id)).status).toBe(404);
    const empty = setup("mkv", new Uint8Array(0), { keepAwake });
    const none = await get(empty.app, empty.id);
    expect([none.status, (await none.arrayBuffer()).byteLength]).toEqual([200, 0]);
    expect(counts()).toEqual({ opened: 0, closed: 0, overrun: false });
  });

  test("a response that is never read opens nothing", async () => {
    const { keepAwake, counts } = counting();
    const { app, id } = setup("mkv", BIG, { keepAwake });
    expect((await get(app, id, "bytes=0-")).status).toBe(206);
    // Long enough for a stream that prefetched on its own to have opened the file.
    await Bun.sleep(50);
    expect(counts()).toEqual({ opened: 0, closed: 0, overrun: false });
  });

  test("seeking: ten abandoned range requests each end their stream once", async () => {
    const { keepAwake, counts } = counting();
    const { app, id } = setup("mkv", BIG, { keepAwake });
    for (let i = 0; i < 10; i++) {
      const res = await get(app, id, `bytes=${i * 100_000}-`);
      expect(res.status).toBe(206);
      const reader = res.body!.getReader();
      expect((await reader.read()).done).toBe(false);
      await reader.cancel();
    }
    const last = await get(app, id, "bytes=1000000-");
    expect(new Uint8Array(await last.arrayBuffer())).toEqual(BIG.slice(1_000_000));
    await until(() => counts().closed >= 11);
    expect(counts()).toEqual({ opened: 11, closed: 11, overrun: false });
  });

  test("a throwing keep-awake tracker does not break the stream", async () => {
    const boom = () => {
      throw new Error("tracker broke");
    };
    const opensThrow = setup("mkv", BIG, { keepAwake: { activity: boom, streamOpened: boom, holding: boom } });
    expect(new Uint8Array(await (await get(opensThrow.app, opensThrow.id)).arrayBuffer())).toEqual(BIG);
    let ends = 0;
    const end = () => {
      ends++;
      boom();
    };
    const endsThrow = setup("mkv", BIG, { keepAwake: { activity: boom, streamOpened: () => end, holding: boom } });
    expect(new Uint8Array(await (await get(endsThrow.app, endsThrow.id)).arrayBuffer())).toEqual(BIG);
    await until(() => ends > 0);
    expect(ends).toBe(1);
    const reader = (await get(endsThrow.app, endsThrow.id)).body!.getReader();
    expect((await reader.read()).done).toBe(false);
    await reader.cancel();
    await until(() => ends > 1);
    expect(ends).toBe(2);
  });
});

describe("GET /api/images/:size/:name", () => {
  const png = new Uint8Array([1, 2, 3, 4]);
  const imgApp = () => {
    const deps = makeDeps();
    let calls = 0;
    const fetchFn = (async () => {
      calls++;
      return new Response(png);
    }) as unknown as FetchFn;
    deps.images = new ImageStore({ dir: join(tmpDir(), "images"), fetchFn });
    return { app: buildApp(deps), calls: () => calls };
  };

  test("serves image with long cache header", async () => {
    const { app } = imgApp();
    const res = await raw(app, "/api/images/w500/abc.png");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/png");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=31536000");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(png);
  });

  test("bad size -> 400", async () => {
    const { app, calls } = imgApp();
    const res = await raw(app, "/api/images/w999/abc.png");
    expect(res.status).toBe(400);
    expect(calls()).toBe(0);
  });

  test("invalid name or upstream failure -> 404", async () => {
    const { app } = imgApp();
    expect((await raw(app, "/api/images/w500/evil.txt")).status).toBe(404);
    const deps = makeDeps();
    deps.images = new ImageStore({
      dir: join(tmpDir(), "images"),
      fetchFn: (async () => new Response("no", { status: 404 })) as unknown as FetchFn,
    });
    const res = await raw(buildApp(deps), "/api/images/w500/gone.jpg");
    expect(res.status).toBe(404);
    expect((await res.json()) as any).toHaveProperty("error");
  });
});
