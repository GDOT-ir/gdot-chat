#!/usr/bin/env bash
set -euo pipefail
# Build locally signed Android release APKs (per-ABI splits + universal fallback)
# via Gradle assembleIntranetRelease.
# Fails closed if release signing credentials or keystore are missing, if the keystore
# is inside git, if ABI compatibility checks fail, or if any expected split APK is missing.
#
# Usage:
#   tools/build/build-release-apk.sh [options]
#
# Options:
#   --offline               Pass --offline to Gradle
#   --check-only            Verify signing config, libsignal hashes, and ABI support without building
#   --out-dir <dir>         Stage all 5 APKs + legacy universal copy into <dir> using
#                           UpdatesController filenames (gdot-chat-<versionCode>-<abi>.apk
#                           and gdot-chat-<versionCode>.apk)
#   --version-code <N>      Version code used when staging into --out-dir (defaults to
#                           versionCode parsed from android/app/build.gradle)
#   --from-apk-dir <dir>    Skip Gradle and collect/verify/stage APKs from <dir>
#   --skip-abi-check        Skip scripts/check-android-abis.mjs preflight check
#   -h, --help              Show this help message

OFFLINE=0
CHECK_ONLY=0
SKIP_ABI_CHECK=0
OUT_DIR=""
VERSION_CODE=""
FROM_APK_DIR=""

EXPECTED_ABIS=("arm64-v8a" "armeabi-v7a" "x86_64" "x86" "universal")

usage() {
  echo "Usage: $0 [--offline] [--check-only] [--out-dir <dir>] [--version-code <N>] [--from-apk-dir <dir>] [--skip-abi-check]"
}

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
    --out-dir)
      if [[ $# -lt 2 ]]; then
        echo "ERROR: --out-dir requires a directory argument." >&2
        exit 1
      fi
      OUT_DIR="$2"
      shift 2
      ;;
    --version-code)
      if [[ $# -lt 2 ]]; then
        echo "ERROR: --version-code requires a positive integer argument." >&2
        exit 1
      fi
      VERSION_CODE="$2"
      shift 2
      ;;
    --from-apk-dir)
      if [[ $# -lt 2 ]]; then
        echo "ERROR: --from-apk-dir requires a directory argument." >&2
        exit 1
      fi
      FROM_APK_DIR="$2"
      shift 2
      ;;
    --skip-abi-check)
      SKIP_ABI_CHECK=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [[ -n "$VERSION_CODE" && ! "$VERSION_CODE" =~ ^[1-9][0-9]*$ ]]; then
  echo "ERROR: --version-code must be a positive integer (got: $VERSION_CODE)." >&2
  exit 1
fi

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

if [[ -z "$FROM_APK_DIR" && ! -x "$REPO_ROOT/android/gradlew" ]]; then
  echo "ERROR: $REPO_ROOT/android/gradlew not found or not executable. Run expo prebuild first." >&2
  exit 1
fi

if [[ -x "$SCRIPT_DIR/verify-libsignal-hashes.sh" ]]; then
  "$SCRIPT_DIR/verify-libsignal-hashes.sh"
fi

if [[ $SKIP_ABI_CHECK -eq 0 && -f "$REPO_ROOT/scripts/check-android-abis.mjs" ]]; then
  if ! command -v node >/dev/null 2>&1; then
    echo "ERROR: node is required to run scripts/check-android-abis.mjs (or pass --skip-abi-check)." >&2
    exit 1
  fi
  node "$REPO_ROOT/scripts/check-android-abis.mjs"
fi

if [[ $CHECK_ONLY -eq 1 ]]; then
  echo "Release build signing configuration verified."
  echo "  Keystore: $GDOT_RELEASE_STORE_FILE"
  echo "  Alias:    $GDOT_RELEASE_KEY_ALIAS"
  echo "  Offline:  $([[ $OFFLINE -eq 1 ]] && echo yes || echo no)"
  echo "  ABIs:     ${EXPECTED_ABIS[*]}"
  exit 0
fi

if [[ -n "$FROM_APK_DIR" ]]; then
  if [[ ! -d "$FROM_APK_DIR" ]]; then
    echo "ERROR: --from-apk-dir does not exist: $FROM_APK_DIR" >&2
    exit 1
  fi
  APK_OUTPUT_DIR="$(cd "$FROM_APK_DIR" && pwd)"
else
  GRADLE_ARGS=("assembleIntranetRelease")
  if [[ $OFFLINE -eq 1 ]]; then
    GRADLE_ARGS+=("--offline")
  fi

  echo "Building locally signed release APKs (${GRADLE_ARGS[*]})..."
  (cd "$REPO_ROOT/android" && ./gradlew "${GRADLE_ARGS[@]}")
  APK_OUTPUT_DIR="$REPO_ROOT/android/app/build/outputs/apk/intranet/release"
fi

# Verify all 4 per-ABI split APKs + universal fallback APK were produced.
MISSING_APKS=()
for abi in "${EXPECTED_ABIS[@]}"; do
  apk_file="$APK_OUTPUT_DIR/app-intranet-${abi}-release.apk"
  if [[ ! -s "$apk_file" ]]; then
    MISSING_APKS+=("$apk_file")
  fi
done

if [[ ${#MISSING_APKS[@]} -gt 0 ]]; then
  echo "ERROR: Expected release APK(s) not found or empty:" >&2
  for missing in "${MISSING_APKS[@]}"; do
    echo "  - $missing" >&2
  done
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
  echo "Verifying signatures on all ${#EXPECTED_ABIS[@]} release APKs with $APKSIGNER..."
  for abi in "${EXPECTED_ABIS[@]}"; do
    apk_file="$APK_OUTPUT_DIR/app-intranet-${abi}-release.apk"
    echo "  [$abi] $apk_file"
    "$APKSIGNER" verify --print-certs "$apk_file"
  done
else
  echo "WARNING: apksigner not found; skipped APK signature verification." >&2
fi

if [[ -f "$REPO_ROOT/scripts/check-android-16kb.mjs" ]]; then
  if ! command -v node >/dev/null 2>&1; then
    echo "ERROR: node is required to run scripts/check-android-16kb.mjs." >&2
    exit 1
  fi
  echo "Verifying 16 KB native library alignment..."
  align_args=()
  for abi in "${EXPECTED_ABIS[@]}"; do
    align_args+=(--apk "$APK_OUTPUT_DIR/app-intranet-${abi}-release.apk")
  done
  node "$REPO_ROOT/scripts/check-android-16kb.mjs" "${align_args[@]}"
fi

compute_sha256() {
  local file="$1"
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  else
    echo "<unavailable>"
  fi
}

echo "Signed release APKs ready (${#EXPECTED_ABIS[@]} artifacts):"
for abi in "${EXPECTED_ABIS[@]}"; do
  apk_file="$APK_OUTPUT_DIR/app-intranet-${abi}-release.apk"
  apk_sha="$(compute_sha256 "$apk_file")"
  apk_bytes="$(wc -c < "$apk_file" | tr -d '[:space:]')"
  echo "  [$abi] $apk_file (${apk_bytes} bytes, sha256=${apk_sha})"
done

# Optionally stage all 5 APKs + legacy universal copy using UpdatesController filenames.
if [[ -n "$OUT_DIR" ]]; then
  if [[ -z "$VERSION_CODE" ]]; then
    GRADLE_FILE="$REPO_ROOT/android/app/build.gradle"
    if [[ -f "$GRADLE_FILE" ]]; then
      VERSION_CODE="$(awk '/^[[:space:]]*versionCode[[:space:]]+[0-9]+/ { print $2; exit }' "$GRADLE_FILE")"
    fi
  fi

  if [[ -z "$VERSION_CODE" || ! "$VERSION_CODE" =~ ^[1-9][0-9]*$ ]]; then
    echo "ERROR: Could not determine positive integer versionCode for staging; pass --version-code <N>." >&2
    exit 1
  fi

  mkdir -p "$OUT_DIR"
  STAGED_DIR="$(cd "$OUT_DIR" && pwd)"

  for abi in "${EXPECTED_ABIS[@]}"; do
    cp "$APK_OUTPUT_DIR/app-intranet-${abi}-release.apk" "$STAGED_DIR/gdot-chat-${VERSION_CODE}-${abi}.apk"
  done
  # Legacy universal filename for GET /v1/updates/apk/{versionCode} clients.
  cp "$APK_OUTPUT_DIR/app-intranet-universal-release.apk" "$STAGED_DIR/gdot-chat-${VERSION_CODE}.apk"

  echo "Staged release APKs for UpdatesController in $STAGED_DIR (versionCode=$VERSION_CODE):"
  for abi in "${EXPECTED_ABIS[@]}"; do
    echo "  [$abi] $STAGED_DIR/gdot-chat-${VERSION_CODE}-${abi}.apk"
  done
  echo "  [legacy] $STAGED_DIR/gdot-chat-${VERSION_CODE}.apk"
fi
