import { expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb } from "../src/db/db";
import { migrate } from "../src/db/schema";

const TABLES = ["shows", "seasons", "items", "files", "playback", "sessions", "settings", "match_overrides", "tmdb_cache"];

/** Takes a current database back to the shape it had before version 5. */
function dropV5(db: Database): void {
  db.run("DROP TABLE collections");
  for (const c of ["collection_id", "release_date", "collection_checked_at"]) db.run(`ALTER TABLE items DROP COLUMN ${c}`);
}

/** Takes a current database back to the shape it had before version 4. */
function dropV4(db: Database): void {
  dropV5(db);
  db.run("DROP TABLE tmdb_episodes");
  for (const c of ["tmdb_status", "missing_ignored", "missing_checked_at"]) db.run(`ALTER TABLE shows DROP COLUMN ${c}`);
}

test("openDb creates all tables", () => {
  const db = openDb(":memory:");
  const names = (db.query("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name);
  for (const t of TABLES) expect(names).toContain(t);
});

test("migrate run twice is a no-op", () => {
  const db = openDb(":memory:");
  db.run("INSERT INTO settings(key, value) VALUES ('k', 'v')");
  migrate(db);
  expect(db.query("SELECT value FROM settings WHERE key='k'").get()).toEqual({ value: "v" });
  expect(db.query("SELECT COUNT(*) AS n FROM schema_version").get()).toEqual({ n: 5 });
});

test("foreign keys are enforced", () => {
  const db = openDb(":memory:");
  expect(() => db.run("INSERT INTO seasons(show_id, number) VALUES (999, 1)")).toThrow();
});

test("a version 1 database gains the shows.audio_language column and keeps its rows", () => {
  const db = openDb(":memory:");
  dropV4(db);
  db.run("ALTER TABLE shows DROP COLUMN audio_language");
  db.run("ALTER TABLE shows DROP COLUMN subtitle_pick");
  db.run("DELETE FROM schema_version WHERE version > 1");
  db.run("INSERT INTO shows(id, category, parsed_key, title) VALUES (1, 'tv', 'tv:lost', 'Lost')");
  migrate(db);
  expect(db.query("SELECT title, audio_language FROM shows WHERE id = 1").get()).toEqual({ title: "Lost", audio_language: null });
});

test("a version 2 database gains the shows.subtitle_pick column and keeps its rows", () => {
  const db = openDb(":memory:");
  dropV4(db);
  db.run("ALTER TABLE shows DROP COLUMN subtitle_pick");
  db.run("DELETE FROM schema_version WHERE version > 2");
  db.run("INSERT INTO shows(id, category, parsed_key, title, audio_language) VALUES (1, 'tv', 'tv:lost', 'Lost', 'ja')");
  migrate(db);
  expect(db.query("SELECT title, audio_language, subtitle_pick FROM shows WHERE id = 1").get())
    .toEqual({ title: "Lost", audio_language: "ja", subtitle_pick: null });
});

test("a version 3 database gains the TMDB episode tables and keeps its rows", () => {
  const db = openDb(":memory:");
  dropV4(db);
  db.run("DELETE FROM schema_version WHERE version > 3");
  db.run("INSERT INTO shows(id, category, parsed_key, title) VALUES (1, 'tv', 'tv:lost', 'Lost')");
  migrate(db);
  expect(db.query("SELECT title, tmdb_status, missing_ignored, missing_checked_at FROM shows WHERE id = 1").get())
    .toEqual({ title: "Lost", tmdb_status: null, missing_ignored: 0, missing_checked_at: null });
  expect(db.query("SELECT COUNT(*) AS n FROM tmdb_episodes").get()).toEqual({ n: 0 });
  expect(db.query("SELECT MAX(version) AS v FROM schema_version").get()).toEqual({ v: 5 });
});

test("a version 4 database gains the film collection columns and keeps its films", () => {
  const db = openDb(":memory:");
  dropV5(db);
  db.run("DELETE FROM schema_version WHERE version > 4");
  db.run("INSERT INTO items(id, type, category, parsed_title, title, tmdb_id) VALUES (1, 'movie', 'movies', 'heat', 'Heat', 949)");
  migrate(db);
  expect(db.query("SELECT title, tmdb_id, collection_id, release_date, collection_checked_at FROM items WHERE id = 1").get())
    .toEqual({ title: "Heat", tmdb_id: 949, collection_id: null, release_date: null, collection_checked_at: null });
  expect(db.query("SELECT COUNT(*) AS n FROM collections").get()).toEqual({ n: 0 });
  expect(db.query("SELECT MAX(version) AS v FROM schema_version").get()).toEqual({ v: 5 });
});
