#!/usr/bin/env bash
set -euo pipefail
# Rebuild the prebuilt Android libgdot_pir_ffi.so for all 4 ABIs and copy them into jniLibs.
# NDK 27 links Android libraries for 4 KB pages unless asked otherwise. The 16 KB linker
# flags come from the repo-root .cargo/config.toml (Android targets only).
# All 4 libraries are built and checked before any committed jniLibs file is replaced.
#
# Usage: modules/gdot-pir/android/build-android.sh
# The NDK is taken from ANDROID_NDK_HOME, then ANDROID_NDK_ROOT, then
# $ANDROID_HOME/ndk/27.1.12297006, then ~/Library/Android/sdk/ndk/27.1.12297006.

NDK_VERSION="27.1.12297006"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
JNI_DIR="$SCRIPT_DIR/src/main/jniLibs"
MANIFEST="$REPO_ROOT/pir/Cargo.toml"

find_ndk() {
  local candidate
  for candidate in "${ANDROID_NDK_HOME:-}" "${ANDROID_NDK_ROOT:-}"; do
    if [[ -n "$candidate" && -d "$candidate" ]]; then
      echo "$candidate"
      return 0
    fi
  done
  local sdk
  for sdk in "${ANDROID_HOME:-}" "${ANDROID_SDK_ROOT:-}" "$HOME/Library/Android/sdk" "$HOME/Android/Sdk"; do
    if [[ -n "$sdk" && -d "$sdk/ndk/$NDK_VERSION" ]]; then
      echo "$sdk/ndk/$NDK_VERSION"
      return 0
    fi
  done
  return 1
}

NDK="$(find_ndk || true)"
if [[ -z "$NDK" || ! -d "$NDK" ]]; then
  echo "ERROR: Android NDK $NDK_VERSION not found. Set ANDROID_NDK_HOME." >&2
  exit 1
fi
if [[ "$(basename "$NDK")" != "$NDK_VERSION" ]]; then
  echo "ERROR: expected NDK $NDK_VERSION, found $NDK" >&2
  exit 1
fi

TOOLCHAIN=""
for host in darwin-x86_64 darwin-arm64 linux-x86_64; do
  if [[ -d "$NDK/toolchains/llvm/prebuilt/$host/bin" ]]; then
    TOOLCHAIN="$NDK/toolchains/llvm/prebuilt/$host/bin"
    break
  fi
done
if [[ -z "$TOOLCHAIN" ]]; then
  echo "ERROR: NDK LLVM toolchain not found under $NDK" >&2
  exit 1
fi
READELF="$TOOLCHAIN/llvm-readelf"
if [[ ! -x "$READELF" ]]; then
  echo "ERROR: llvm-readelf not found in $TOOLCHAIN" >&2
  exit 1
fi

if [[ ! -f "$REPO_ROOT/.cargo/config.toml" ]]; then
  echo "ERROR: $REPO_ROOT/.cargo/config.toml is missing; Android libraries would be linked for 4 KB pages." >&2
  exit 1
fi
if [[ -n "${RUSTFLAGS:-}" || -n "${CARGO_ENCODED_RUSTFLAGS:-}" ]]; then
  echo "ERROR: RUSTFLAGS or CARGO_ENCODED_RUSTFLAGS is set and would replace the 16 KB flags in .cargo/config.toml. Unset it and retry." >&2
  exit 1
fi

# rust target | ABI folder | NDK clang
TARGETS=(
  "aarch64-linux-android|arm64-v8a|aarch64-linux-android26-clang"
  "armv7-linux-androideabi|armeabi-v7a|armv7a-linux-androideabi26-clang"
  "i686-linux-android|x86|i686-linux-android26-clang"
  "x86_64-linux-android|x86_64|x86_64-linux-android26-clang"
)

STAGE="$(mktemp -d "${TMPDIR:-/tmp}/gdot-pir-android.XXXXXX")"
trap 'rm -rf "$STAGE"' EXIT

check_alignment() {
  local file="$1"
  local label="$2"
  local aligns
  aligns="$("$READELF" -lW "$file" | awk '$1 == "LOAD" { print $NF }')"
  if [[ -z "$aligns" ]]; then
    echo "ERROR: $label has no LOAD segments" >&2
    return 1
  fi
  local align
  local bad=0
  while IFS= read -r align; do
    if (( align < 16384 )); then
      bad=1
    fi
  done <<< "$aligns"
  if [[ $bad -ne 0 ]]; then
    echo "ERROR: $label is not 16 KB aligned. LOAD alignments: $(echo "$aligns" | tr '\n' ' ')" >&2
    return 1
  fi
  echo "  $label LOAD alignments: $(echo "$aligns" | tr '\n' ' ')"
}

echo "Building libgdot_pir_ffi.so with NDK $NDK_VERSION (API 26)"
for entry in "${TARGETS[@]}"; do
  IFS='|' read -r target abi clang <<< "$entry"
  linker="$TOOLCHAIN/$clang"
  if [[ ! -x "$linker" ]]; then
    echo "ERROR: linker not found: $linker" >&2
    exit 1
  fi
  env_target="$(echo "$target" | tr '[:lower:]-' '[:upper:]_')"
  echo "== $target ($abi)"
  (
    cd "$REPO_ROOT"
    export "CARGO_TARGET_${env_target}_LINKER=$linker"
    # CC_<target> names contain hyphens, which bash export rejects.
    env "CC_$target=$linker" "AR_$target=$TOOLCHAIN/llvm-ar" \
      cargo build --locked --manifest-path "$MANIFEST" --release -p gdot-pir-ffi --target "$target"
  )
  built="$REPO_ROOT/pir/target/$target/release/libgdot_pir_ffi.so"
  if [[ ! -s "$built" ]]; then
    echo "ERROR: build output missing: $built" >&2
    exit 1
  fi
  mkdir -p "$STAGE/$abi"
  cp "$built" "$STAGE/$abi/libgdot_pir_ffi.so"
  check_alignment "$STAGE/$abi/libgdot_pir_ffi.so" "$abi/libgdot_pir_ffi.so"
done

echo "All 4 libraries are 16 KB aligned. Replacing jniLibs binaries."
for entry in "${TARGETS[@]}"; do
  IFS='|' read -r target abi clang <<< "$entry"
  mkdir -p "$JNI_DIR/$abi"
  cp "$STAGE/$abi/libgdot_pir_ffi.so" "$JNI_DIR/$abi/libgdot_pir_ffi.so"
  chmod 755 "$JNI_DIR/$abi/libgdot_pir_ffi.so"
  echo "  wrote $JNI_DIR/$abi/libgdot_pir_ffi.so"
done
