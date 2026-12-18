import { expect, test } from "bun:test";
import { buildApp } from "../../src/http/app";
import type { TvApp } from "../../src/tvApp";
import { makeDeps, raw, request } from "./helpers";

const APK = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]);
const sha = new Bun.CryptoHasher("sha256").update(APK).digest("hex");
const tvApp: TvApp = { versionCode: 47, versionName: "0.1.47", size: 9, sha256: sha, blob: new Blob([APK]) };

test("without an app both routes are 404", async () => {
  const app = buildApp(makeDeps());
  for (const path of ["/api/app", "/api/app/apk"]) {
    const r = await request(app, path);
    expect(r.status).toBe(404);
    expect(r.json.error).toBe("This server carries no TV app");
  }
});

test("GET /api/app describes the app", async () => {
  const app = buildApp(makeDeps({ tvApp }));
  expect((await request(app, "/api/app")).json).toEqual({ versionCode: 47, versionName: "0.1.47", size: 9, sha256: sha, url: "/api/app/apk" });
});

test("GET /api/app/apk serves the bytes", async () => {
  const app = buildApp(makeDeps({ tvApp }));
  const res = await raw(app, "/api/app/apk");
  expect(res.status).toBe(200);
  expect(res.headers.get("Content-Type")).toBe("application/vnd.android.package-archive");
  expect(res.headers.get("Content-Length")).toBe("9");
  expect(new Uint8Array(await res.arrayBuffer())).toEqual(APK);
});

test("both routes need the paired TV's token", async () => {
  const app = buildApp(makeDeps({ tvApp }));
  for (const path of ["/api/app", "/api/app/apk"]) expect((await request(app, path, { headers: { Authorization: "" } })).status).toBe(401);
});
