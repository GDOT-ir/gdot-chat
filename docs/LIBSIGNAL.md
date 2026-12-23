# Native `libsignal` Integration, Offline Vendoring & Licensing

GDOT-chat `0.4.0` uses Signal's official Rust `libsignal` library (**v0.109.3**) for 1:1 PQXDH/Double Ratchet, Group Sender Keys, and Sealed Sender.

## 1. Module Layout

- `modules/gdot-libsignal/android/` — Expo Android module wrapping `org.signal:libsignal-android:0.109.3` (`arm64-v8a` and `armeabi-v7a`).
- `modules/gdot-libsignal/ios/` — Expo iOS module (`GdotLibSignalModule.swift`, `GdotLibSignal.podspec`) linking the `LibSignalClient` XCFramework built by `tools/build/build-libsignal-ios.sh` (FEAT-03). All 13 session, Sender Key and Sealed Sender methods are implemented in Swift, mirroring the Android module (D-01). See [IOS_ANDROID_PARITY.md](IOS_ANDROID_PARITY.md).
- The old `modules/libsignal` module has been removed (SEC-10); `modules/gdot-libsignal` is the only native libsignal module.
- `lib/crypto/providers/native-libsignal-provider.ts` — Production React Native bridge implementing `SignalCryptoProvider`.
- `lib/crypto/providers/node-libsignal-provider.ts` — Node/Vitest/Server-E2E provider backed by `@signalapp/libsignal-client@0.109.3` (dev-only).
- `lib/crypto/no-legacy-signal-in-prod.test.ts` — Static guard verifying zero production imports of `@privacyresearch/libsignal-protocol-typescript` or `@signalapp/libsignal-client`.

## 2. Android Build Requirements

- **Core library desugaring:** `org.signal:libsignal-android:0.109.3` requires `compileOptions { coreLibraryDesugaringEnabled true }` and `coreLibraryDesugaring("com.android.tools:desugar_jdk_libs:2.1.5")` in `android/app/build.gradle`.
- **Packaging hygiene:** `android/app/build.gradle` and `modules/gdot-libsignal/android/build.gradle` exclude `libsignal_jni_testing.so` and desktop JNI resources (`**/*.dylib`, `**/*.dll`, `libsignal_jni*.so`) from the packaged APK. Stripped `libsignal_jni.so` adds ~9.7 MiB (`arm64-v8a`) and ~7.2 MiB (`armeabi-v7a`) uncompressed (~5 MiB compressed per ABI).

## 3. Pinned SHA-256 Verification & Offline Intranet Builds

Because upstream `libsignal-android-0.109.3.aar` (232 MB) and `libsignal-client-0.109.3.jar` (172 MB) ship with full debug symbols (404 MB combined), they are **not** committed to git. Instead:

1. Exact SHA-256 checksums for all 6 Maven artifacts (`.aar`, `.jar`, `.pom`, `.module`) are pinned in `tools/build/libsignal-0.109.3.sha256`.
2. **Gradle verification:** `modules/gdot-libsignal/android/build.gradle` runs `verifyLibSignalChecksums` on every `preBuild` and fails the build on any SHA-256 mismatch.
3. **Standalone verification & air-gapped export:**
   ```bash
   # Verify local Gradle cache or vendored Maven2 directory
   tools/build/verify-libsignal-hashes.sh

   # Export verified artifacts into a portable offline Maven2 directory
   tools/build/verify-libsignal-hashes.sh --export-m2 ~/gdot-vendor-m2
   ```
4. **Offline build on an air-gapped machine:**
   ```bash
   export GDOT_LIBSIGNAL_M2="$HOME/gdot-vendor-m2"
   tools/build/build-release-apk.sh --offline
   ```
   (Alternatively, copy the exported directory to `modules/gdot-libsignal/android/vendor-m2/`, which is gitignored and discovered automatically by Gradle.)

## 4. License Notice (AGPL-3.0-only)

Official Signal `libsignal` (`org.signal:libsignal-android`, `org.signal:libsignal-client`, `@signalapp/libsignal-client`, and `LibSignalClient`) is licensed under the **GNU Affero General Public License v3.0 only (AGPL-3.0-only)**. Any distribution of GDOT-chat binaries incorporating `libsignal` must comply with AGPL-3.0-only (including corresponding source availability and license notices). See [`THIRD_PARTY_LICENSES.md`](../THIRD_PARTY_LICENSES.md).
