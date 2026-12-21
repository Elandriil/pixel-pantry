#!/usr/bin/env bash
# Zips dist/win and publishes it as the asset of the GitHub Release tagged `win-latest`.
# The zip carries the TV app and is over GitHub's 100 MB limit for a file in a branch, hence a release (2 GB per asset).
# The asset is replaced every time, so rebuilds never pile up. Needs the GitHub CLI: brew install gh, then gh auth login.
# Usage: bash scripts/publish-dist.sh            (zips the existing dist/win)
#        bash scripts/publish-dist.sh --build    (runs package-win.sh first)
set -euo pipefail
cd "$(dirname "$0")/.."

# Check the GitHub CLI before the slow build, so a missing login does not cost a rebuild.
if ! command -v gh >/dev/null 2>&1 || ! gh auth status >/dev/null 2>&1; then
  echo "GitHub CLI is not set up: brew install gh, then gh auth login" >&2
  exit 1
fi

[ "${1:-}" = "--build" ] && bash scripts/package-win.sh
for f in PixelPantry.exe ffprobe.exe README.txt "Start Pixel Pantry.vbs"; do
  [ -f "dist/win/$f" ] || { echo "missing dist/win/$f (run scripts/package-win.sh)" >&2; exit 1; }
done

# The notes describe the build, not this checkout: package-win.sh wrote what it built from next to dist/win.
INFO=dist/win.build-info
[ -f "$INFO" ] || { echo "missing $INFO: dist/win was packaged by an older package-win.sh, so its source is unknown. Run scripts/package-win.sh again (or this script with --build)." >&2; exit 1; }
info() { sed -n "s/^$1=//p" "$INFO" | head -n 1; }
BUILT=$(info built)
SRC=$(info commit)
[ "$(info dirty)" = "no" ] || SRC="$SRC plus uncommitted changes"
TVAPP="$(info tvVersionName) (version code $(info tvVersionCode))"
FFPROBE=$(info ffprobeAsset)
[ -n "$BUILT" ] && [ -n "$(info commit)" ] && [ -n "$(info tvVersionCode)" ] && [ -n "$FFPROBE" ] || { echo "$INFO is incomplete: run scripts/package-win.sh again." >&2; exit 1; }

ZIP=dist/PixelPantry-win.zip
rm -f "$ZIP"
(cd dist && zip -q -r -9 PixelPantry-win.zip win)
SIZE=$(du -h "$ZIP" | cut -f1)
# The tag only anchors the download: the script never pushes, so the tag does not follow the source.
NOTES=$(printf 'Pixel Pantry Windows build %s (%s)\n\nUnzip PixelPantry-win.zip, then read win/README.txt.\nBuilt %s from commit %s.\nIt carries the TV app %s and ffprobe from %s.\nThe tag win-latest only anchors this download and does not follow the source, so the "Source code" archives on this page are not the source of this build.\n' "$BUILT" "$SIZE" "$BUILT" "$SRC" "$TVAPP" "$FFPROBE")

TAG=win-latest
publish() {
  if gh release view "$TAG" >/dev/null 2>&1; then
    gh release upload "$TAG" "$ZIP" --clobber || return 1
    gh release edit "$TAG" --title "Pixel Pantry for Windows" --notes "$NOTES" --latest || return 1
  else
    gh release create "$TAG" "$ZIP" --title "Pixel Pantry for Windows" --notes "$NOTES" --latest || return 1
  fi
}
if ! publish; then
  echo "publish-dist: the upload did not finish. The release may have no zip right now, so the download link is broken: run this script again." >&2
  exit 1
fi
echo "published $ZIP ($SIZE) to the release $TAG (built from $SRC)"
