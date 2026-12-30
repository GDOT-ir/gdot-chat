#!/usr/bin/env bash
set -euo pipefail
# Requires Xcode installed on macOS.
rustup target add aarch64-apple-ios aarch64-apple-ios-sim
cargo build --manifest-path ../../../pir/Cargo.toml --release -p gdot-pir-ffi --target aarch64-apple-ios
cargo build --manifest-path ../../../pir/Cargo.toml --release -p gdot-pir-ffi --target aarch64-apple-ios-sim
rm -rf GdotPirFfi.xcframework
xcodebuild -create-xcframework \
  -library ../../../pir/target/aarch64-apple-ios/release/libgdot_pir_ffi.a -headers ../include \
  -library ../../../pir/target/aarch64-apple-ios-sim/release/libgdot_pir_ffi.a -headers ../include \
  -output GdotPirFfi.xcframework
