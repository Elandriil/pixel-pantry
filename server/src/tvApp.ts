import { dirname, join } from "node:path";
import type { Logger } from "./log";

export interface TvApp { versionCode: number; versionName: string; size: number; sha256: string /* lowercase hex */; blob: Blob }

/** AGP's output-metadata.json: elements[0].versionCode (integer >= 1) and .versionName (non-empty string). Anything else is null. */
export function parseApkMetadata(json: string): { versionCode: number; versionName: string } | null {
  try {
    const first = (JSON.parse(json) as { elements?: unknown[] } | null)?.elements?.[0] as
      | { versionCode?: unknown; versionName?: unknown }
      | undefined;
    const { versionCode, versionName } = first ?? {};
    if (typeof versionCode !== "number" || !Number.isInteger(versionCode) || versionCode < 1) return null;
    if (typeof versionName !== "string" || versionName === "") return null;
    return { versionCode, versionName };
  } catch {
    return null;
  }
}

const EMBEDDED_APK = /^tv-app(-[a-z0-9]+)?\.apk$/;
const EMBEDDED_META = /^tv-app(-[a-z0-9]+)?\.meta$/;
const nameOf = (b: Blob) => (b as { name?: string }).name ?? "";

/**
 * The app this server carries. `envPath` (PANTRY_TV_APK: a path to an APK; `output-metadata.json` is read from the
 * same folder) wins; else the embedded pair whose names match /^tv-app(-[a-z0-9]+)?\.apk$/ and
 * /^tv-app(-[a-z0-9]+)?\.meta$/ (Bun may add a hash); else null. Never throws. An APK without usable metadata is
 * null plus one `log.warn`.
 */
export async function loadTvApp(opts: { embedded: readonly Blob[]; envPath: string | undefined; log: Logger }): Promise<TvApp | null> {
  const { embedded, envPath, log } = opts;
  try {
    let apk: Blob | undefined;
    let metaText: string | null = null;
    let source: string;
    if (envPath) {
      source = envPath;
      const file = Bun.file(envPath);
      apk = file;
      if (!(await file.exists())) {
        log.warn("TV app not loaded: PANTRY_TV_APK does not exist", { path: envPath });
        return null;
      }
      const meta = Bun.file(join(dirname(envPath), "output-metadata.json"));
      metaText = (await meta.exists()) ? await meta.text() : null;
    } else {
      apk = embedded.find((b) => EMBEDDED_APK.test(nameOf(b)));
      if (!apk) return null;
      source = nameOf(apk);
      const meta = embedded.find((b) => EMBEDDED_META.test(nameOf(b)));
      metaText = meta ? await meta.text() : null;
    }
    const version = metaText === null ? null : parseApkMetadata(metaText);
    if (!version) {
      log.warn("TV app not loaded: no usable version metadata beside the APK", { apk: source });
      return null;
    }
    const bytes = new Uint8Array(await apk.arrayBuffer());
    const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
    return { ...version, size: bytes.length, sha256, blob: new Blob([bytes]) };
  } catch (err) {
    log.warn("TV app not loaded", { error: err instanceof Error ? err.message : String(err) });
    return null;
  }
}
