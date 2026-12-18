import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { FolderError, listFolders } from "../src/fs/folders";
import { tmpDir } from "./helpers";

const WIN = process.platform === "win32";

/** Directories `b`, `A`, `a2`, `a10`, `.hidden`; a file; a link to `b`; a link to nothing. */
function tree(): string {
  const root = tmpDir();
  for (const d of ["b", "A", "a2", "a10", ".hidden"]) mkdirSync(join(root, d));
  writeFileSync(join(root, "file.txt"), "x");
  symlinkSync(join(root, "b"), join(root, "link"), "dir");
  symlinkSync(join(root, "missing"), join(root, "dead"), "dir");
  return root;
}

const failure = async (fn: () => Promise<unknown>): Promise<unknown> => {
  try {
    await fn();
  } catch (err) {
    return err;
  }
  return null;
};

test("lists sub-folders by name, without files, hidden folders and broken links", async () => {
  const root = tree();
  const l = await listFolders(root);
  expect(l.path).toBe(root);
  expect(l.parent).toBe(dirname(root));
  expect(l.folders.map((f) => f.name)).toEqual(["A", "a2", "a10", "b", "link"]);
  expect(l.folders.map((f) => f.path)).toEqual(["A", "a2", "a10", "b", "link"].map((n) => join(root, n)));
  expect((await listFolders(join(root, "b"))).folders).toEqual([]);
});

test("normalises the path it was given", async () => {
  const root = tree();
  expect((await listFolders(join(root, "b") + "/../")).path).toBe(root);
  expect((await listFolders(root + "/")).path).toBe(root);
});

test.skipIf(WIN)("the root has no parent", async () => {
  const l = await listFolders("/");
  expect(l.path).toBe("/");
  expect(l.parent).toBeNull();
});

test("says why a folder cannot be opened", async () => {
  const root = tree();
  const relative = await failure(() => listFolders("relative/dir"));
  expect(relative).toBeInstanceOf(FolderError);
  expect((relative as Error).message).toBe("relative/dir is not a full path");
  const missing = join(root, "nope");
  expect(((await failure(() => listFolders(missing))) as Error).message).toBe(`${missing} can't be found`);
  expect(await failure(() => listFolders(missing))).toBeInstanceOf(FolderError);
  const file = join(root, "file.txt");
  expect(((await failure(() => listFolders(file))) as Error).message).toBe(`${file} is not a folder`);
  expect(((await failure(() => listFolders(""))) as Error).message).toBe(" is not a full path");
});

test.skipIf(WIN || process.getuid?.() === 0)("a folder without read permission is reported as such", async () => {
  const locked = join(tree(), "b");
  chmodSync(locked, 0o000);
  try {
    const err = await failure(() => listFolders(locked));
    expect(err).toBeInstanceOf(FolderError);
    expect((err as Error).message).toBe(`${locked} can't be opened: no permission`);
  } finally {
    chmodSync(locked, 0o755);
  }
});

test("starting places off Windows are the home folder and the mounted volumes", async () => {
  const home = tmpDir();
  const volumes = tmpDir();
  mkdirSync(join(volumes, "USB"));
  mkdirSync(join(volumes, "Media"));
  writeFileSync(join(volumes, "note.txt"), "x");
  expect(await listFolders(null, { platform: "darwin", home, volumes })).toEqual({
    path: null,
    parent: null,
    folders: [
      { name: "Home", path: home },
      { name: "Media", path: join(volumes, "Media") },
      { name: "USB", path: join(volumes, "USB") },
    ],
  });
  expect((await listFolders(null, { platform: "linux", home, volumes: join(volumes, "absent") })).folders).toEqual([
    { name: "Home", path: home },
    { name: "/", path: "/" },
  ]);
});

test("starting places on Windows are the drives that exist", async () => {
  const l = await listFolders(null, { platform: "win32", exists: (p) => p === "C:\\" || p === "E:\\" });
  expect(l).toEqual({
    path: null,
    parent: null,
    folders: [
      { name: "C:", path: "C:\\" },
      { name: "E:", path: "E:\\" },
    ],
  });
});

test("listing a folder does not hold up the server while a disk answers", () => {
  // a promise: the disk is asked off the thread that serves the TV
  expect(listFolders(tree())).toBeInstanceOf(Promise);
  expect(listFolders(null, { platform: "win32", exists: async () => false })).toBeInstanceOf(Promise);
});
