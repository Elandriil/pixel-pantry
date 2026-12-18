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

ZIP=dist/PixelPantry-win.zip
rm -f "$ZIP"
(cd dist && zip -q -r -9 PixelPantry-win.zip win)
SIZE=$(du -h "$ZIP" | cut -f1)
SRC=$(git rev-parse --short HEAD)
NOTES=$(printf 'Pixel Pantry Windows build %s (%s)\n\nUnzip PixelPantry-win.zip, then read win/README.txt.\nBuilt from main commit %s.\n' "$(date +%Y-%m-%d)" "$SIZE" "$SRC")

TAG=win-latest
if gh release view "$TAG" >/dev/null 2>&1; then
  gh release upload "$TAG" "$ZIP" --clobber
  gh release edit "$TAG" --title "Pixel Pantry for Windows" --notes "$NOTES" --latest
else
  gh release create "$TAG" "$ZIP" --title "Pixel Pantry for Windows" --notes "$NOTES" --latest
fi
echo "published $ZIP ($SIZE) to the release $TAG (built from $SRC)"
