#!/usr/bin/env bash
set -euo pipefail

# FEAT-03: Reproducible build script for GdotLibSignal.xcframework (signalapp/libsignal v0.109.3).
# Cross-compiles the official Signal Rust FFI crate (libsignal-ffi) for iOS device (arm64)
# and iOS Simulator (arm64 + optional x86_64) and packages them into an XCFramework with
# C headers + module.modulemap under modules/gdot-libsignal/ios/Frameworks/GdotLibSignal.xcframework.
#
# Prerequisites on macOS:
#   - Full Xcode (xcode-select -p pointing to /Applications/Xcode.app/Contents/Developer)
#   - Rust toolchain (rustup, cargo) with targets:
#       rustup target add aarch64-apple-ios aarch64-apple-ios-sim
#   - git, lipo, xcodebuild
#
# Usage:
#   tools/build/build-libsignal-ios.sh [--skip-tests] [--include-x86-sim] [--src-dir <dir>]

LIBSIGNAL_VERSION="0.109.3"
LIBSIGNAL_TAG="v${LIBSIGNAL_VERSION}"
LIBSIGNAL_REPO="https://github.com/signalapp/libsignal.git"

SKIP_TESTS=0
INCLUDE_X86_SIM=0
SRC_DIR=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --skip-tests)
      SKIP_TESTS=1
      shift
      ;;
    --include-x86-sim)
      INCLUDE_X86_SIM=1
      shift
      ;;
    --src-dir)
      SRC_DIR="${2:-}"
      if [[ -z "$SRC_DIR" ]]; then
        echo "ERROR: --src-dir requires a directory path" >&2
        exit 1
      fi
      shift 2
      ;;
    -h|--help)
      echo "Usage: $0 [--skip-tests] [--include-x86-sim] [--src-dir <dir>]"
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
OUT_DIR="$REPO_ROOT/modules/gdot-libsignal/ios/Frameworks"
XCFRAMEWORK_PATH="$OUT_DIR/GdotLibSignal.xcframework"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "ERROR: Building GdotLibSignal.xcframework requires macOS with Xcode." >&2
  exit 1
fi

for tool in cargo rustup git lipo xcodebuild; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "ERROR: Required tool '$tool' not found in PATH." >&2
    exit 1
  fi
done

if ! xcodebuild -version >/dev/null 2>&1; then
  echo "ERROR: Full Xcode is required (Command Line Tools alone cannot run xcodebuild -create-xcframework)." >&2
  echo "Install Xcode from the App Store and run: sudo xcode-select -s /Applications/Xcode.app/Contents/Developer" >&2
  exit 1
fi

REQUIRED_TARGETS=("aarch64-apple-ios" "aarch64-apple-ios-sim")
if [[ $INCLUDE_X86_SIM -eq 1 ]]; then
  REQUIRED_TARGETS+=("x86_64-apple-ios")
fi

INSTALLED_TARGETS="$(rustup target list --installed)"
for target in "${REQUIRED_TARGETS[@]}"; do
  if ! grep -qx "$target" <<<"$INSTALLED_TARGETS"; then
    echo "Installing missing Rust target: $target"
    rustup target add "$target"
  fi
done

WORK_DIR=""
STAGE_DIR=""
cleanup() {
  if [[ -n "$STAGE_DIR" && -d "$STAGE_DIR" ]]; then rm -rf "$STAGE_DIR"; fi
  if [[ -n "$WORK_DIR" && -d "$WORK_DIR" ]]; then rm -rf "$WORK_DIR"; fi
}
trap cleanup EXIT

if [[ -z "$SRC_DIR" ]]; then
  WORK_DIR="$(mktemp -d /tmp/gdot-libsignal-ios.XXXXXX)"
  SRC_DIR="$WORK_DIR/libsignal"
  echo "Cloning signalapp/libsignal at pinned tag ${LIBSIGNAL_TAG}..."
  git clone --depth 1 --branch "$LIBSIGNAL_TAG" "$LIBSIGNAL_REPO" "$SRC_DIR"
else
  echo "Using existing libsignal source directory: $SRC_DIR"
fi

if [[ $SKIP_TESTS -eq 0 ]]; then
  echo "Running cargo test -p libsignal-ffi..."
  (cd "$SRC_DIR" && cargo test -p libsignal-ffi)
fi

echo "Building libsignal-ffi for aarch64-apple-ios (device)..."
(cd "$SRC_DIR" && cargo build --release -p libsignal-ffi --target aarch64-apple-ios)

echo "Building libsignal-ffi for aarch64-apple-ios-sim (Apple Silicon simulator)..."
(cd "$SRC_DIR" && cargo build --release -p libsignal-ffi --target aarch64-apple-ios-sim)

DEVICE_LIB="$SRC_DIR/target/aarch64-apple-ios/release/libsignal_ffi.a"
SIM_ARM64_LIB="$SRC_DIR/target/aarch64-apple-ios-sim/release/libsignal_ffi.a"

if [[ ! -f "$DEVICE_LIB" || ! -f "$SIM_ARM64_LIB" ]]; then
  echo "ERROR: Expected static libraries not found after cargo build." >&2
  exit 1
fi

STAGE_DIR="$(mktemp -d /tmp/gdot-libsignal-stage.XXXXXX)"

if [[ $INCLUDE_X86_SIM -eq 1 ]]; then
  echo "Building libsignal-ffi for x86_64-apple-ios (Intel simulator)..."
  (cd "$SRC_DIR" && cargo build --release -p libsignal-ffi --target x86_64-apple-ios)
  SIM_X86_LIB="$SRC_DIR/target/x86_64-apple-ios/release/libsignal_ffi.a"
  SIM_LIB="$STAGE_DIR/libsignal_ffi_sim.a"
  lipo -create "$SIM_ARM64_LIB" "$SIM_X86_LIB" -output "$SIM_LIB"
else
  SIM_LIB="$SIM_ARM64_LIB"
fi

HEADERS_DIR="$STAGE_DIR/Headers"
mkdir -p "$HEADERS_DIR"

HEADER_CANDIDATE=""
for candidate in \
  "$SRC_DIR/swift/Sources/SignalFfi/signal_ffi.h" \
  "$SRC_DIR/rust/bridge/ffi/signal_ffi.h"; do
  if [[ -f "$candidate" ]]; then
    HEADER_CANDIDATE="$candidate"
    break
  fi
done

if [[ -n "$HEADER_CANDIDATE" ]]; then
  cp "$HEADER_CANDIDATE" "$HEADERS_DIR/signal_ffi.h"
else
  echo "WARN: signal_ffi.h not found in expected paths; generating via cbindgen if available..."
  if command -v cbindgen >/dev/null 2>&1; then
    (cd "$SRC_DIR/rust/bridge/ffi" && cbindgen --output "$HEADERS_DIR/signal_ffi.h")
  else
    echo "ERROR: signal_ffi.h missing and cbindgen not installed." >&2
    exit 1
  fi
fi

cat <<'MAP' > "$HEADERS_DIR/module.modulemap"
module SignalFfi {
  header "signal_ffi.h"
  export *
}
MAP

mkdir -p "$OUT_DIR"
rm -rf "$XCFRAMEWORK_PATH"

echo "Creating $XCFRAMEWORK_PATH..."
xcodebuild -create-xcframework \
  -library "$DEVICE_LIB" -headers "$HEADERS_DIR" \
  -library "$SIM_LIB" -headers "$HEADERS_DIR" \
  -output "$XCFRAMEWORK_PATH"

echo "Built GdotLibSignal.xcframework successfully at: $XCFRAMEWORK_PATH"
shasum -a 256 "$DEVICE_LIB" "$SIM_LIB"
