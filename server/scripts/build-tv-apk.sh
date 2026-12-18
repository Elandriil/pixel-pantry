#!/usr/bin/env bash
# Builds the signed release TV app and copies it to <out-dir>/tv-app.apk plus its version metadata to <out-dir>/tv-app.meta.
set -euo pipefail
[ $# -eq 1 ] || { echo "usage: build-tv-apk.sh <out-dir>" >&2; exit 1; }
mkdir -p "$1"
OUT="$(cd "$1" && pwd)"
TV="$(cd "$(dirname "$0")/../../tv" && pwd)"

fail() { echo "build-tv-apk: $1" >&2; exit 1; }

[ -n "${JAVA_HOME:-}" ] && [ -x "$JAVA_HOME/bin/java" ] || fail "JAVA_HOME is not set to a JDK (the TV app needs JDK 17, e.g. /opt/homebrew/opt/openjdk@17)"
SDK="${ANDROID_HOME:-}"
if [ -z "$SDK" ] && [ -f "$TV/local.properties" ]; then
  SDK="$(sed -n 's/^sdk\.dir=//p' "$TV/local.properties" | head -n 1)"
fi
[ -n "$SDK" ] && [ -d "$SDK" ] || fail "Android SDK not found (set ANDROID_HOME, or sdk.dir in tv/local.properties)"
export ANDROID_HOME="$SDK"
[ -f "$TV/keystore.properties" ] || fail "tv/keystore.properties is missing: refusing to package an APK signed with the debug key"

if [ -n "$(git -C "$TV" status --porcelain -- "$TV")" ]; then
  echo "WARNING: tv/ has uncommitted changes; this APK carries the last commit's versionCode and a TV that already has that version will not be offered it" >&2
fi

(cd "$TV" && ./gradlew :app:assembleRelease) || fail "the Gradle build failed"

REL="$TV/app/build/outputs/apk/release"
[ -f "$REL/app-release.apk" ] && [ -f "$REL/output-metadata.json" ] || fail "Gradle finished but $REL has no app-release.apk and output-metadata.json"
cp "$REL/app-release.apk" "$OUT/tv-app.apk"
cp "$REL/output-metadata.json" "$OUT/tv-app.meta"
echo "TV app: $OUT/tv-app.apk"
