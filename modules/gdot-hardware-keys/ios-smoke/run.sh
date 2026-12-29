#!/bin/sh
# Compiles HardwareKeyStore.swift (no Expo dependency) with a smoke test, runs it on this Mac
# (real Secure Enclave on Apple silicon; key handles kept in memory, nothing written to the
# keychain) and re-verifies the SE signatures with @noble/curves.
set -e
cd "$(dirname "$0")"
OUT="${TMPDIR:-/tmp}/gdot-hwk-smoke"
cc -std=c99 -O3 -c ../ios/GdotArgon2idC.c -o "$OUT.o"
swiftc -O -import-objc-header ../ios/GdotArgon2idC.h -o "$OUT" "$OUT.o" ../ios/CArgon2id.swift ../ios/HardwareKeyStore.swift ../ios/GdotNativeKeyVault.swift ../ios/NativeArgon2id.swift ../ios/NativeScrypt.swift main.swift
"$OUT" | tee "$OUT.log"
(cd ../../.. && node modules/gdot-hardware-keys/ios-smoke/verify-noble.cjs) < "$OUT.log"
rm -f "$OUT" "$OUT.log" "$OUT.o"
