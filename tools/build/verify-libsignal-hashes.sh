#!/usr/bin/env bash
set -euo pipefail
# Verify SHA-256 checksums of pinned org.signal:libsignal-{android,client}:0.109.3 artifacts.
# Optionally export them into a portable offline Maven2 repository directory for air-gapped builds.
#
# Usage:
#   tools/build/verify-libsignal-hashes.sh
#   tools/build/verify-libsignal-hashes.sh --export-m2 /path/to/vendor-m2
#   tools/build/verify-libsignal-hashes.sh --fetch
#
# --fetch first downloads every manifest artifact that is not already present into
# modules/gdot-libsignal/android/vendor-m2 (gitignored), straight from Signal's Maven repo.
# Gradle only guarantees the .aar/.jar in its cache: the .pom/.module metadata files are
# dropped by Gradle cache cleanup, so relying on the cache made verification flaky on CI.
# Downloaded files are still checked against the pinned SHA-256 below.

EXPORT_DIR=""
FETCH=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --fetch)
      FETCH=1
      shift
      ;;
    --export-m2)
      EXPORT_DIR="${2:-}"
      if [[ -z "$EXPORT_DIR" ]]; then
        echo "ERROR: --export-m2 requires a directory path" >&2
        exit 1
      fi
      shift 2
      ;;
    -h|--help)
      echo "Usage: $0 [--fetch] [--export-m2 <dir>]"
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
MANIFEST="$SCRIPT_DIR/libsignal-0.109.3.sha256"

if [[ ! -f "$MANIFEST" ]]; then
  echo "ERROR: Missing checksum manifest: $MANIFEST" >&2
  exit 1
fi

sha256_file() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    echo "ERROR: Neither shasum nor sha256sum is available" >&2
    exit 1
  fi
}

collect_local_m2_candidates() {
  LOCAL_M2_CANDIDATES=()
  if [[ -n "${GDOT_LIBSIGNAL_M2:-}" && -d "${GDOT_LIBSIGNAL_M2}" ]]; then
    LOCAL_M2_CANDIDATES+=("${GDOT_LIBSIGNAL_M2}")
  fi
  if [[ -d "$REPO_ROOT/modules/gdot-libsignal/android/vendor-m2" ]]; then
    LOCAL_M2_CANDIDATES+=("$REPO_ROOT/modules/gdot-libsignal/android/vendor-m2")
  fi
}
collect_local_m2_candidates

GRADLE_CACHE="${GRADLE_USER_HOME:-$HOME/.gradle}/caches/modules-2/files-2.1"

find_artifact() {
  local rel="$1"
  local base
  base="$(basename "$rel")"
  # 1. Check local vendored Maven2 repositories first.
  for m2 in "${LOCAL_M2_CANDIDATES[@]+${LOCAL_M2_CANDIDATES[@]}}"; do
    if [[ -f "$m2/$rel" ]]; then
      echo "$m2/$rel"
      return 0
    fi
  done
  # 2. Fall back to Gradle's local cache.
  local artifact_dir
  artifact_dir="$(echo "$rel" | awk -F/ '{print $1"."$2"/"$3"/"$4}')"
  if [[ -d "$GRADLE_CACHE/$artifact_dir" ]]; then
    local found
    found="$(find "$GRADLE_CACHE/$artifact_dir" -type f -name "$base" 2>/dev/null | head -n 1 || true)"
    if [[ -n "$found" && -f "$found" ]]; then
      echo "$found"
      return 0
    fi
  fi
  return 1
}

SIGNAL_MAVEN="https://build-artifacts.signal.org/libraries/maven"
FETCH_M2="$REPO_ROOT/modules/gdot-libsignal/android/vendor-m2"

if [[ $FETCH -eq 1 ]]; then
  if ! command -v curl >/dev/null 2>&1; then
    echo "ERROR: --fetch needs curl" >&2
    exit 1
  fi
  while IFS= read -r line; do
    [[ -z "$line" || "$line" == \#* ]] && continue
    rel="$(echo "$line" | awk '{print $2}')"
    if find_artifact "$rel" >/dev/null; then
      continue
    fi
    dest="$FETCH_M2/$rel"
    mkdir -p "$(dirname "$dest")"
    echo "Fetching $SIGNAL_MAVEN/$rel"
    if ! curl --fail --silent --show-error --location --retry 3 \
      --proto '=https' --proto-redir '=https' --tlsv1.2 \
      --output "$dest.part" "$SIGNAL_MAVEN/$rel" </dev/null; then
      rm -f "$dest.part"
      echo "ERROR: could not download $rel" >&2
      exit 1
    fi
    mv -f "$dest.part" "$dest"
  done < "$MANIFEST"
  # vendor-m2 may have been created by the fetch above; look there during verification.
  collect_local_m2_candidates
fi

VERIFIED=0
FAILED=0

while IFS= read -r line; do
  [[ -z "$line" || "$line" == \#* ]] && continue
  expected="$(echo "$line" | awk '{print $1}')"
  rel="$(echo "$line" | awk '{print $2}')"
  if ! found="$(find_artifact "$rel")"; then
    echo "MISSING: $rel (expected $expected)" >&2
    FAILED=$((FAILED + 1))
    continue
  fi
  actual="$(sha256_file "$found")"
  if [[ "$actual" != "$expected" ]]; then
    echo "HASH MISMATCH: $rel" >&2
    echo "  file:     $found" >&2
    echo "  expected: $expected" >&2
    echo "  actual:   $actual" >&2
    FAILED=$((FAILED + 1))
    continue
  fi
  VERIFIED=$((VERIFIED + 1))
  if [[ -n "$EXPORT_DIR" ]]; then
    dest="$EXPORT_DIR/$rel"
    mkdir -p "$(dirname "$dest")"
    cp -f "$found" "$dest"
  fi
done < "$MANIFEST"

if [[ $FAILED -gt 0 ]]; then
  echo "ERROR: libsignal artifact verification failed ($FAILED failed, $VERIFIED verified)." >&2
  exit 1
fi

echo "libsignal 0.109.3 SHA-256 verification passed ($VERIFIED/$VERIFIED artifacts matched)."
if [[ -n "$EXPORT_DIR" ]]; then
  echo "Exported verified offline Maven2 repo to: $EXPORT_DIR"
fi
