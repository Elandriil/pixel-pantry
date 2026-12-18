import { expect, test } from "bun:test";
import { parsePick, pickOf, subtitleChoiceFor, type SubtitlePick } from "../src/playback/subtitle";
import type { SubtitleTrack } from "../src/types";

const embedded = (index: number, lang: string | null, label: string): SubtitleTrack =>
  ({ id: `embedded:${index}`, label, lang, url: null, format: "embedded" });
const sidecar = (name: string, lang: string | null, label: string): SubtitleTrack =>
  ({ id: `sidecar:${name}`, label, lang, url: `/x/${name}`, format: "srt" });

const english: SubtitlePick = { language: "en", embedded: true, label: "English" };

test("a pick describes the picked track; off is a pick; an id that names no track is none", () => {
  const tracks = [embedded(2, "eng", "English"), sidecar("a.et.srt", "et", "ET")];
  expect(pickOf(tracks, "embedded:2")).toEqual({ language: "en", embedded: true, label: "English" });
  expect(pickOf(tracks, "sidecar:a.et.srt")).toEqual({ language: "et", embedded: false, label: "ET" });
  expect(pickOf(tracks, "off")).toBe("off");
  expect(pickOf(tracks, "embedded:9")).toBeNull();
});

test("a stored pick survives the round trip; anything else reads as none", () => {
  for (const pick of ["off", english] as SubtitlePick[]) expect(parsePick(JSON.stringify(pick))).toEqual(pick);
  for (const raw of [null, "", "nope", "{}", '{"language":1,"embedded":true,"label":"x"}']) expect(parsePick(raw)).toBeNull();
});

test("without a pick the item's own choice is reported", () => {
  const tracks = [embedded(2, "eng", "English")];
  expect(subtitleChoiceFor(tracks, null, null)).toBeNull();
  expect(subtitleChoiceFor(tracks, "embedded:2", null)).toBe("embedded:2");
});

test("off is off for every episode, whatever it chose before", () => {
  expect(subtitleChoiceFor([embedded(2, "eng", "English")], "embedded:2", "off")).toBe("off");
});

test("the track of the picked language is chosen over the item's older choice in another language", () => {
  const tracks = [embedded(2, "est", "Eesti"), embedded(3, "en", "English")];
  expect(subtitleChoiceFor(tracks, "embedded:2", english)).toBe("embedded:3");
  expect(subtitleChoiceFor(tracks, "off", english)).toBe("embedded:3");
});

test("an episode without the picked language keeps its own choice", () => {
  const tracks = [embedded(2, "est", "Eesti")];
  expect(subtitleChoiceFor(tracks, null, english)).toBeNull();
  expect(subtitleChoiceFor(tracks, "embedded:2", english)).toBe("embedded:2");
});

test("the item's own choice stands when it is in the picked language", () => {
  const tracks = [embedded(2, "eng", "English"), sidecar("a.en.srt", "en", "English"), sidecar("a.en.2.srt", "en", "English #2")];
  expect(subtitleChoiceFor(tracks, "sidecar:a.en.2.srt", english)).toBe("sidecar:a.en.2.srt");
});

test("among several tracks of the language: the same sort (full or SDH/signs), then embedded or file, then the label", () => {
  const sdh = embedded(2, "eng", "English SDH");
  const file = sidecar("a.en.srt", "en", "English");
  // A full-subtitles file beats an embedded SDH track for an embedded full pick.
  expect(subtitleChoiceFor([sdh, file], null, english)).toBe(file.id);
  // The same sort in both: the embedded one, like the pick.
  expect(subtitleChoiceFor([file, embedded(3, "eng", "eng")], null, english)).toBe("embedded:3");
  // Two full embedded tracks: the one with the pick's label, whatever the case.
  expect(subtitleChoiceFor([embedded(2, "eng", "Dialogue A"), embedded(3, "eng", "ENGLISH ")], null, english)).toBe("embedded:3");
  // A signs pick takes the signs track.
  const signs: SubtitlePick = { language: "en", embedded: true, label: "Signs & Songs" };
  expect(subtitleChoiceFor([embedded(2, "eng", "Full"), embedded(3, "eng", "Signs")], null, signs)).toBe("embedded:3");
  // Nothing tells them apart: the first.
  expect(subtitleChoiceFor([embedded(2, "eng", "A"), embedded(3, "eng", "B")], null, english)).toBe("embedded:2");
});

test("a pick of an untagged file matches untagged tracks only", () => {
  const pick: SubtitlePick = { language: null, embedded: false, label: "Sidecar" };
  expect(subtitleChoiceFor([embedded(2, "eng", "English"), sidecar("b.srt", null, "Sidecar")], null, pick)).toBe("sidecar:b.srt");
  expect(subtitleChoiceFor([embedded(2, "eng", "English")], null, pick)).toBeNull();
});
