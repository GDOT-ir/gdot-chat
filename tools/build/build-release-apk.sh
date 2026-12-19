#!/usr/bin/env bash
set -euo pipefail
# Build a locally signed Android release APK via Gradle assembleRelease.
# Fails closed if release signing credentials or keystore are missing, or if the keystore is inside git.
# Usage: tools/build/build-release-apk.sh [--offline] [--check-only]

OFFLINE=0
CHECK_ONLY=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --offline)
      OFFLINE=1
      shift
      ;;
    --check-only)
      CHECK_ONLY=1
      shift
      ;;
    -h|--help)
      echo "Usage: $0 [--offline] [--check-only]"
      exit 0
      ;;
    *)
      echo "ERROR: Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

# Load external signing properties file if env vars are not already set.
PROPS_FILE="${GDOT_RELEASE_SIGNING_PROPERTIES:-$HOME/.gdot-release-signing.properties}"
if [[ -f "$PROPS_FILE" ]]; then
  while IFS='=' read -r k v; do
    k="$(echo "$k" | xargs)"
    [[ -z "$k" || "$k" == \#* ]] && continue
    case "$k" in
      GDOT_RELEASE_STORE_FILE|GDOT_RELEASE_STORE_PASSWORD|GDOT_RELEASE_KEY_ALIAS|GDOT_RELEASE_KEY_PASSWORD)
        if [[ -z "${!k:-}" ]]; then
          export "$k=$v"
        fi
        ;;
    esac
  done < "$PROPS_FILE"
fi

MISSING=()
[[ -z "${GDOT_RELEASE_STORE_FILE:-}" ]] && MISSING+=("GDOT_RELEASE_STORE_FILE")
[[ -z "${GDOT_RELEASE_STORE_PASSWORD:-}" ]] && MISSING+=("GDOT_RELEASE_STORE_PASSWORD")
[[ -z "${GDOT_RELEASE_KEY_ALIAS:-}" ]] && MISSING+=("GDOT_RELEASE_KEY_ALIAS")
[[ -z "${GDOT_RELEASE_KEY_PASSWORD:-}" ]] && MISSING+=("GDOT_RELEASE_KEY_PASSWORD")

if [[ ${#MISSING[@]} -gt 0 ]]; then
  echo "ERROR: Missing required release signing configuration: ${MISSING[*]}" >&2
  echo "Set these environment variables or configure $PROPS_FILE." >&2
  echo "To create a keystore outside the repo, run: tools/build/generate-release-keystore.sh" >&2
  exit 1
fi

if [[ ! -f "$GDOT_RELEASE_STORE_FILE" ]]; then
  echo "ERROR: Release keystore file does not exist: $GDOT_RELEASE_STORE_FILE" >&2
  exit 1
fi

STORE_DIR="$(cd "$(dirname "$GDOT_RELEASE_STORE_FILE")" && pwd)"
if git -C "$STORE_DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "ERROR: Refusing to build with a release keystore located inside a git repository ($GDOT_RELEASE_STORE_FILE)." >&2
  echo "Move the keystore outside the repo (e.g. $HOME/gdot-keys/)." >&2
  exit 1
fi

if [[ ! -x "$REPO_ROOT/android/gradlew" ]]; then
  echo "ERROR: $REPO_ROOT/android/gradlew not found or not executable. Run expo prebuild first." >&2
  exit 1
fi

if [[ -x "$SCRIPT_DIR/verify-libsignal-hashes.sh" ]]; then
  "$SCRIPT_DIR/verify-libsignal-hashes.sh"
fi

if [[ $CHECK_ONLY -eq 1 ]]; then
  echo "Release build signing configuration verified."
  echo "  Keystore: $GDOT_RELEASE_STORE_FILE"
  echo "  Alias:    $GDOT_RELEASE_KEY_ALIAS"
  echo "  Offline:  $([[ $OFFLINE -eq 1 ]] && echo yes || echo no)"
  exit 0
fi

GRADLE_ARGS=("assembleIntranetRelease")
if [[ $OFFLINE -eq 1 ]]; then
  GRADLE_ARGS+=("--offline")
fi

echo "Building locally signed release APK (${GRADLE_ARGS[*]})..."
(cd "$REPO_ROOT/android" && ./gradlew "${GRADLE_ARGS[@]}")

APK_PATH="$REPO_ROOT/android/app/build/outputs/apk/intranet/release/app-intranet-release.apk"
if [[ ! -f "$APK_PATH" ]]; then
  echo "ERROR: Expected APK not found at $APK_PATH" >&2
  exit 1
fi

# Locate apksigner (PATH or Android SDK build-tools).
APKSIGNER=""
if command -v apksigner >/dev/null 2>&1; then
  APKSIGNER="$(command -v apksigner)"
else
  SDK_ROOT="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}"
  if [[ -d "$SDK_ROOT/build-tools" ]]; then
    APKSIGNER="$(find "$SDK_ROOT/build-tools" -maxdepth 2 -name apksigner -type f 2>/dev/null | sort -V | tail -n 1 || true)"
  fi
fi

if [[ -n "$APKSIGNER" && -x "$APKSIGNER" ]]; then
  echo "Verifying APK signature with $APKSIGNER..."
  "$APKSIGNER" verify --print-certs "$APK_PATH"
else
  echo "WARNING: apksigner not found; skipped APK signature verification." >&2
fi

if command -v shasum >/dev/null 2>&1; then
  APK_SHA256="$(shasum -a 256 "$APK_PATH" | awk '{print $1}')"
elif command -v sha256sum >/dev/null 2>&1; then
  APK_SHA256="$(sha256sum "$APK_PATH" | awk '{print $1}')"
else
  APK_SHA256="<unavailable>"
fi

echo "Signed release APK ready:"
echo "  APK:    $APK_PATH"
echo "  SHA256: $APK_SHA256"
