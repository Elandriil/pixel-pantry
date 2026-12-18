import type { SubtitleTrack } from "../types";
import { languageKey } from "./audio";

/**
 * A show's subtitle pick. Picking subtitles on an episode (a track, or off) sets the pick for the whole show; from
 * then on every episode of the show reports the matching track as its subtitle choice, so the player starts with
 * it. The pick describes the track (its language, embedded or a file, its label), not its id: stream numbers and
 * file names differ from episode to episode.
 */
export type SubtitlePick = typeof OFF | { language: string | null; embedded: boolean; label: string };

export const OFF = "off";

const isEmbedded = (t: SubtitleTrack) => t.format === "embedded";

/** Tracks that are not the full subtitles: for the hard of hearing, forced lines, signs, a commentary. */
const SPECIAL = /\b(sdh|forced|hearing|impaired|commentary|signs?)\b/i;
const isSpecial = (label: string) => SPECIAL.test(label);

const sameLabel = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** The pick a save of subtitle `picked` (a track id, or off) makes; null when it names no track of the item. */
export function pickOf(tracks: SubtitleTrack[], picked: string): SubtitlePick | null {
  if (picked === OFF) return OFF;
  const t = tracks.find((x) => x.id === picked);
  return t ? { language: languageKey(t.lang), embedded: isEmbedded(t), label: t.label } : null;
}

/** A pick as stored on the show (`JSON.stringify` of it); null for none or anything unreadable. */
export function parsePick(raw: string | null): SubtitlePick | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as unknown;
    if (v === OFF) return OFF;
    if (typeof v !== "object" || v === null) return null;
    const { language, embedded, label } = v as Record<string, unknown>;
    if ((language !== null && typeof language !== "string") || typeof embedded !== "boolean" || typeof label !== "string") return null;
    return { language, embedded, label };
  } catch {
    return null;
  }
}

/**
 * The subtitle choice to report for an item. Without a show pick it is the item's stored choice. Off is off.
 * With a track pick, the item's own choice stands when it is a track of that language (the exact one among
 * several); otherwise the file's track of that language is chosen: one of the pick's sort first (full subtitles,
 * or SDH/forced/signs), then embedded or a file like the pick, then one with its label, then the first. A file
 * without the language keeps the item's choice. An untagged pick matches untagged tracks.
 */
export function subtitleChoiceFor(tracks: SubtitleTrack[], itemChoice: string | null, pick: SubtitlePick | null): string | null {
  if (pick === null) return itemChoice;
  if (pick === OFF) return OFF;
  const inLanguage = tracks.filter((t) => languageKey(t.lang) === pick.language);
  if (inLanguage.some((t) => t.id === itemChoice)) return itemChoice;
  const special = isSpecial(pick.label);
  const score = (t: SubtitleTrack) =>
    (isSpecial(t.label) === special ? 4 : 0) + (isEmbedded(t) === pick.embedded ? 2 : 0) + (sameLabel(t.label, pick.label) ? 1 : 0);
  let best: SubtitleTrack | null = null;
  for (const t of inLanguage) if (best === null || score(t) > score(best)) best = t;
  return best ? best.id : itemChoice;
}
