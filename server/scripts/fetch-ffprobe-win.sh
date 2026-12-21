#!/usr/bin/env bash
# Fetches a current Windows ffprobe.exe for the distribution. ffprobe parses every media file in the library,
# including files that came from anywhere, so it must not be the 2021 build that ffprobe-static ships, and it must not
# be left on an old FFmpeg line either (so this never falls back to an older cached zip).
# Source: the "latest" release of FFmpeg-Builds (https://github.com/FFmpeg-Builds/FFmpeg-Builds), the static LGPL win64
# build (ffprobe.exe runs alone). Upstream rotates its release lines, so the line is not pinned: the release's asset list
# is read and the highest ffmpeg-nX.Y-latest-win64-lgpl-X.Y.zip wins (not master, gpl or shared).
# FFPROBE_WIN_ASSET (an asset name in that release) or FFPROBE_WIN_URL (a full URL, file:// included) skip the lookup.
# Usage: bash scripts/fetch-ffprobe-win.sh <output path, e.g. dist/win/ffprobe.exe> [file to write the asset name to]
set -euo pipefail

# Reads a release's JSON (or any text with asset names) on stdin, prints the newest matching asset name (nothing if none).
# Numeric compare per field, so 10.0 is newer than 9.1.
pick_asset() {
  { grep -oE 'ffmpeg-n[0-9]+\.[0-9]+-latest-win64-lgpl-[0-9]+\.[0-9]+\.zip' || true; } |
    awk '{ v = $0; sub(/^ffmpeg-n/, "", v); sub(/-.*/, "", v); w = $0; sub(/.*-lgpl-/, "", w); sub(/\.zip$/, "", w); if (v == w) print v, $0 }' |
    sort -u | sort -t. -k1,1n -k2,2n | tail -1 | cut -d' ' -f2
}
# Sourced for a test: define the function only.
[ "${BASH_SOURCE[0]}" = "$0" ] || return 0

cd "$(dirname "$0")/.."

OUT=${1:?output path required}
ASSET_FILE=${2:-}
REPO=FFmpeg-Builds/FFmpeg-Builds
if [ -n "${FFPROBE_WIN_ASSET:-}" ]; then
  ASSET=$FFPROBE_WIN_ASSET
elif [ -n "${FFPROBE_WIN_URL:-}" ]; then
  ASSET=$(basename "$FFPROBE_WIN_URL")
else
  ASSET=$(curl -fsSL "https://api.github.com/repos/$REPO/releases/tags/latest" | pick_asset || true)
  [ -n "$ASSET" ] || {
    echo "fetch-ffprobe-win: cannot find a current win64 lgpl build in the FFmpeg-Builds release (network? upstream renamed its files?). Set FFPROBE_WIN_ASSET or FFPROBE_WIN_URL to choose one." >&2
    exit 1
  }
fi
URL=${FFPROBE_WIN_URL:-https://github.com/$REPO/releases/download/latest/$ASSET}
CACHE=dist/cache
ZIP="$CACHE/$ASSET"

mkdir -p "$CACHE" "$(dirname "$OUT")"
# Downloads go to a .part file and are moved into place only when complete, so an interrupted one is never taken
# for a cached zip. The "latest" asset is rebuilt upstream; -z re-downloads only when the server has a newer file
# (otherwise nothing is written and the cached zip stays).
PART="$ZIP.part"
rm -f "$PART"
if [ -f "$ZIP" ]; then
  curl -fsSL -z "$ZIP" -o "$PART" "$URL" || { rm -f "$PART"; echo "fetch-ffprobe-win: download failed: $URL" >&2; exit 1; }
  if [ -s "$PART" ]; then mv -f "$PART" "$ZIP"; else rm -f "$PART"; fi
else
  curl -fsSL -o "$PART" "$URL" || { rm -f "$PART"; echo "fetch-ffprobe-win: download failed: $URL" >&2; exit 1; }
  mv -f "$PART" "$ZIP"
fi

INNER=$(unzip -Z1 "$ZIP" | grep -E '/bin/ffprobe\.exe$' | head -1)
[ -n "$INNER" ] || { echo "ffprobe.exe not found inside $ZIP" >&2; exit 1; }
unzip -p "$ZIP" "$INNER" > "$OUT"
[ -s "$OUT" ] || { echo "extracted ffprobe.exe is empty" >&2; exit 1; }
[ -z "$ASSET_FILE" ] || printf '%s\n' "$ASSET" > "$ASSET_FILE"
echo "ffprobe.exe from $ASSET -> $OUT ($(du -h "$OUT" | cut -f1))"
