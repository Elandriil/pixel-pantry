import { existsSync, readdirSync, statSync } from "node:fs";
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
  exists: (p: string) => boolean;
}

/** A folder that cannot be listed; the message is written for the owner. */
export class FolderError extends Error {}

const byName = (a: FolderEntry, b: FolderEntry) => a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true });

function hidden(name: string, platform: NodeJS.Platform): boolean {
  if (name.startsWith(".")) return true;
  return platform === "win32" && (name.startsWith("$") || name === "System Volume Information");
}

/** Sub-folders of `dir`: directories and links to directories. Entries that cannot be examined are left out. */
function subFolders(dir: string, platform: NodeJS.Platform): FolderEntry[] {
  const out: FolderEntry[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (hidden(e.name, platform)) continue;
    const path = join(dir, e.name);
    let isDir = e.isDirectory();
    if (!isDir && e.isSymbolicLink()) {
      try {
        isDir = statSync(path).isDirectory();
      } catch {}
    }
    if (isDir) out.push({ name: e.name, path });
  }
  return out.sort(byName);
}

function startingPlaces(env: FolderEnv): FolderEntry[] {
  if (env.platform === "win32") {
    const drives: FolderEntry[] = [];
    for (let c = 65; c <= 90; c++) {
      const letter = String.fromCharCode(c);
      if (env.exists(`${letter}:\\`)) drives.push({ name: `${letter}:`, path: `${letter}:\\` });
    }
    return drives;
  }
  const home: FolderEntry = { name: "Home", path: env.home };
  let volumes: FolderEntry[] | null = null;
  try {
    volumes = subFolders(env.volumes, env.platform);
  } catch {}
  return volumes ? [home, ...volumes] : [home, { name: "/", path: "/" }];
}

/**
 * What the admin page's folder browser shows: folder names only, never files or their contents.
 * Throws `FolderError` when `path` cannot be listed.
 */
export function listFolders(path: string | null, env: Partial<FolderEnv> = {}): FolderListing {
  const e: FolderEnv = { platform: process.platform, home: homedir(), volumes: "/Volumes", exists: existsSync, ...env };
  if (path === null) return { path: null, parent: null, folders: startingPlaces(e) };
  if (!isAbsolute(path)) throw new FolderError(`${path} is not a full path`);
  const dir = resolve(path);
  let folders: FolderEntry[];
  try {
    if (!statSync(dir).isDirectory()) throw new FolderError(`${path} is not a folder`);
    folders = subFolders(dir, e.platform);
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
