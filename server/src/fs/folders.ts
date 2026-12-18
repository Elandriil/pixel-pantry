import { access, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

export interface FolderEntry {
  name: string;
  path: string;
}

/** The sub-folders of `path`. `path` null is the list of starting places; `parent` null means "back to those". */
export interface FolderListing {
  path: string | null;
  parent: string | null;
  folders: FolderEntry[];
}

export interface FolderEnv {
  platform: NodeJS.Platform;
  home: string;
  /** Where removable and network volumes are mounted (macOS). */
  volumes: string;
  exists: (p: string) => boolean | Promise<boolean>;
}

/** A folder that cannot be listed; the message is written for the owner. */
export class FolderError extends Error {}

const byName = (a: FolderEntry, b: FolderEntry) => a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true });

function hidden(name: string, platform: NodeJS.Platform): boolean {
  if (name.startsWith(".")) return true;
  return platform === "win32" && (name.startsWith("$") || name === "System Volume Information");
}

// The disk is always asked through the promise API: a drive that is asleep or a network share that is gone can
// take seconds to answer, and the same thread streams video to the TV.
const exists = (p: string): Promise<boolean> =>
  access(p).then(
    () => true,
    () => false,
  );

/** Sub-folders of `dir`: directories and links to directories. Entries that cannot be examined are left out. */
async function subFolders(dir: string, platform: NodeJS.Platform): Promise<FolderEntry[]> {
  const entries = (await readdir(dir, { withFileTypes: true })).filter((e) => !hidden(e.name, platform));
  const found = await Promise.all(
    entries.map(async (e): Promise<FolderEntry | null> => {
      const path = join(dir, e.name);
      let isDir = e.isDirectory();
      if (!isDir && e.isSymbolicLink()) {
        isDir = await stat(path).then(
          (s) => s.isDirectory(),
          () => false,
        );
      }
      return isDir ? { name: e.name, path } : null;
    }),
  );
  return found.filter((f): f is FolderEntry => f !== null).sort(byName);
}

async function startingPlaces(env: FolderEnv): Promise<FolderEntry[]> {
  if (env.platform === "win32") {
    const letters = Array.from({ length: 26 }, (_, i) => String.fromCharCode(65 + i));
    const there = await Promise.all(letters.map((letter) => env.exists(`${letter}:\\`)));
    return letters.filter((_, i) => there[i]).map((letter) => ({ name: `${letter}:`, path: `${letter}:\\` }));
  }
  const home: FolderEntry = { name: "Home", path: env.home };
  const volumes = await subFolders(env.volumes, env.platform).catch(() => null);
  return volumes ? [home, ...volumes] : [home, { name: "/", path: "/" }];
}

/**
 * What the admin page's folder browser shows: folder names only, never files or their contents.
 * Throws `FolderError` when `path` cannot be listed.
 */
export async function listFolders(path: string | null, env: Partial<FolderEnv> = {}): Promise<FolderListing> {
  const e: FolderEnv = { platform: process.platform, home: homedir(), volumes: "/Volumes", exists, ...env };
  if (path === null) return { path: null, parent: null, folders: await startingPlaces(e) };
  if (!isAbsolute(path)) throw new FolderError(`${path} is not a full path`);
  const dir = resolve(path);
  let folders: FolderEntry[];
  try {
    if (!(await stat(dir)).isDirectory()) throw new FolderError(`${path} is not a folder`);
    folders = await subFolders(dir, e.platform);
  } catch (err) {
    if (err instanceof FolderError) throw err;
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") throw new FolderError(`${path} can't be found`);
    if (code === "EACCES" || code === "EPERM") throw new FolderError(`${path} can't be opened: no permission`);
    throw new FolderError(`${path} can't be opened`);
  }
  const up = dirname(dir);
  return { path: dir, parent: up === dir ? null : up, folders };
}
