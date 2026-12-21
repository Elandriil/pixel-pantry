#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

OUT=dist/win
# What publish-dist.sh puts in the release notes. Next to dist/win, not in it, so it is not in the zip. Written last,
# so it exists only beside a package that finished.
INFO=dist/win.build-info
rm -rf "$OUT" "$INFO" dist/cache/ffprobe-asset
mkdir -p "$OUT"
COMMIT=$(git rev-parse --short HEAD)
DIRTY=no
[ -z "$(git status --porcelain)" ] || DIRTY=yes

# The release TV app travels inside the exe (served at /api/app); the script needs JDK 17, the Android SDK and tv/keystore.properties.
bash scripts/build-tv-apk.sh dist/cache/tv-app

# --entry-naming: the two extra inputs would otherwise both be written as tv-app.js and collide; --asset-naming keeps their embedded names plain.
# --windows-hide-console is rejected when cross-compiling from non-Windows, so the console is hidden via the .vbs launcher instead.
bun build --compile --target=bun-windows-x64 --minify \
  --asset-naming="[name].[ext]" --entry-naming="[dir]/[name]-[hash].[ext]" \
  ./src/index.ts dist/cache/tv-app/tv-app.apk dist/cache/tv-app/tv-app.meta --outfile "$OUT/PixelPantry.exe"

# A current ffprobe (ffprobe-static bundles FFmpeg 4.4 from 2021; ffprobe reads untrusted media files).
bash scripts/fetch-ffprobe-win.sh "$OUT/ffprobe.exe" dist/cache/ffprobe-asset
cp scripts/README.win.txt "$OUT/README.txt"
printf '%s\r\n' \
  'Set sh = CreateObject("WScript.Shell")' \
  'Set fso = CreateObject("Scripting.FileSystemObject")' \
  'dir = fso.GetParentFolderName(WScript.ScriptFullName)' \
  'If Not fso.FileExists(dir & "\PixelPantry.exe") Then' \
  '  MsgBox "PixelPantry.exe was not found next to this script." & vbCrLf & vbCrLf & "If you opened this from inside the zip file, extract the whole zip first (right-click the zip, Extract All), then run Start Pixel Pantry.vbs from the extracted folder.", vbExclamation, "Pixel Pantry"' \
  '  WScript.Quit 1' \
  'End If' \
  'sh.CurrentDirectory = dir' \
  'sh.Run """" & dir & "\PixelPantry.exe""", 0, False' > "$OUT/Start Pixel Pantry.vbs"

for f in PixelPantry.exe ffprobe.exe README.txt "Start Pixel Pantry.vbs"; do
  [ -f "$OUT/$f" ] || { echo "missing $OUT/$f" >&2; exit 1; }
done

meta() { sed -n "s/^ *\"$1\": *\"\{0,1\}\([^\",]*\).*/\1/p" dist/cache/tv-app/tv-app.meta | head -n 1; }
# A commit made during the build means the exe may mix two commits: say so, as for uncommitted changes.
[ "$(git rev-parse --short HEAD)" = "$COMMIT" ] || DIRTY=yes
printf '%s\n' \
  "commit=$COMMIT" \
  "dirty=$DIRTY" \
  "built=$(date +%Y-%m-%d)" \
  "tvVersionName=$(meta versionName)" \
  "tvVersionCode=$(meta versionCode)" \
  "ffprobeAsset=$(cat dist/cache/ffprobe-asset)" > "$INFO"
ls -la "$OUT"
cat "$INFO"
