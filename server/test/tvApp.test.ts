import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Logger } from "../src/log";
import { loadTvApp, parseApkMetadata } from "../src/tvApp";
import { tmpDir } from "./helpers";

const APK = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]);
const META = '{"elements":[{"versionCode":47,"versionName":"0.1.47"}]}';
const sha = (b: Uint8Array) => new Bun.CryptoHasher("sha256").update(b).digest("hex");

function makeLog() {
  const file = join(tmpDir(), "logs", "server.log");
  return { log: new Logger(file), warnings: () => (readFileSync(file, { encoding: "utf8", flag: "a+" }).match(/ WARN /g) ?? []).length };
}

test("parseApkMetadata reads AGP's file and refuses anything else", () => {
  expect(parseApkMetadata(META)).toEqual({ versionCode: 47, versionName: "0.1.47" });
  for (const bad of ["not json", "{}", '{"elements":[]}', '{"elements":[{"versionCode":"47","versionName":"x"}]}',
    '{"elements":[{"versionCode":0,"versionName":"x"}]}', '{"elements":[{"versionCode":47,"versionName":""}]}'])
    expect(parseApkMetadata(bad)).toBeNull();
});

test("an embedded pair is found, with or without Bun's hash in the names", async () => {
  const { log } = makeLog();
  for (const [a, m] of [["tv-app.apk", "tv-app.meta"], ["tv-app-a1b2c3d4.apk", "tv-app-9f8e7d6c.meta"]]) {
    const app = await loadTvApp({ embedded: [new File([APK], a!), new File([META], m!)], envPath: undefined, log });
    expect(app).toMatchObject({ versionCode: 47, versionName: "0.1.47", size: APK.length, sha256: sha(APK) });
  }
});

test("PANTRY_TV_APK wins over the embedded pair and reads output-metadata.json beside it", async () => {
  const { log } = makeLog();
  const dir = tmpDir();
  const other = new Uint8Array([9, 9, 9, 9]);
  writeFileSync(join(dir, "app.apk"), other);
  writeFileSync(join(dir, "output-metadata.json"), '{"elements":[{"versionCode":99,"versionName":"0.1.99"}]}');
  const app = await loadTvApp({ embedded: [new File([APK], "tv-app.apk"), new File([META], "tv-app.meta")], envPath: join(dir, "app.apk"), log });
  expect(app).toMatchObject({ versionCode: 99, versionName: "0.1.99", size: 4, sha256: sha(other) });
  expect(app!.blob.size).toBe(4);
});

test("no APK anywhere is null without a warning", async () => {
  const { log, warnings } = makeLog();
  expect(await loadTvApp({ embedded: [], envPath: undefined, log })).toBeNull();
  expect(await loadTvApp({ embedded: [new File(["x"], "something-else.bin")], envPath: undefined, log })).toBeNull();
  expect(warnings()).toBe(0);
});

test("an APK without usable metadata is null with one warning", async () => {
  const noJson = tmpDir();
  writeFileSync(join(noJson, "app.apk"), APK);
  const cases: Parameters<typeof loadTvApp>[0]["embedded"][] = [[new File([APK], "tv-app.apk")], [new File([APK], "tv-app.apk"), new File(["{}"], "tv-app.meta")]];
  for (const embedded of cases) {
    const { log, warnings } = makeLog();
    expect(await loadTvApp({ embedded, envPath: undefined, log })).toBeNull();
    expect(warnings()).toBe(1);
  }
  for (const envPath of [join(noJson, "app.apk"), join(noJson, "missing.apk")]) {
    const { log, warnings } = makeLog();
    expect(await loadTvApp({ embedded: [], envPath, log })).toBeNull();
    expect(warnings()).toBe(1);
  }
});
