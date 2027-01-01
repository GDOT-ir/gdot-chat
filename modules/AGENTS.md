# modules/AGENTS.md — Native Android & iOS Modules (`modules/` and `plugins/`)

Read [../AGENTS.md](../AGENTS.md) first. This guide covers local Expo native modules in `modules/` and Expo config plugins in `plugins/`.

## Native modules & config plugins

- **Modules (`modules/`):**
  - `gdot-libsignal/` — Native Signal `libsignal` bindings (Android AAR/JNI + iOS XCFramework 13-method Swift bindings).
  - `gdot-tls-pinning/` — SPKI TLS pinning (Android OkHttp + iOS `GdotPinnedURLProtocol`).
  - `gdot-hardware-keys/` — Hardware-backed key storage & DB-key vault (Android Keystore + iOS Secure Enclave / Keychain).
  - `gdot-encrypted-media/` — Native encrypted media helpers.
  - `gdot-background-sync/` — Cold-wake background delivery/sync.
  - `gdot-mesh/` — Phone-to-phone offline BLE/Wi-Fi Direct mesh transport.
  - `gdot-apk-updater/` — Signed intranet APK updater (`intranet` flavor).
  - `gdot-pir/` — Native private-information-retrieval client for private online status.
- **Config plugins (`plugins/`):**
  - `with-gdot-intranet.js`, `with-gdot-tls-pinning.js`, `with-gdot-ios-permissions.js`, `with-gdot-mesh.js`, `with-gdot-release-hardening.js`, `with-gdot-detox.js`, `with-gdot-libsignal-android.js` (restores libsignal desugaring and packaging settings after `expo prebuild`), `with-gdot-maven-repos.js`.

## Non-negotiable native invariants

1. **Android & iOS security parity** (see [../docs/IOS_ANDROID_PARITY.md](../docs/IOS_ANDROID_PARITY.md)):
   - **TLS pinning:** All network paths must honor configured SPKI pins on both OkHttp (Android) and `GdotPinnedURLProtocol` (iOS).
   - **Keychain & backup exclusion:** iOS Keychain items must set `kSecAttrSynchronizable: false`; sensitive files/databases must be excluded from iCloud/Android cloud backups (checked by `mobile-backup-and-ats` in `npm run security:check`).
   - **Screen-capture protection:** Keep `FLAG_SECURE` (Android) and privacy-cover / capture protection (iOS) intact.
   - **iOS `libsignal` XCFramework:** Keep all 13 Swift methods aligned with JS bindings; rebuild via [../tools/build/build-libsignal-ios.sh](../tools/build/build-libsignal-ios.sh) and verify checksums via [../tools/build/verify-libsignal-hashes.sh](../tools/build/verify-libsignal-hashes.sh) (see [../docs/LIBSIGNAL.md](../docs/LIBSIGNAL.md)).
2. **4-ABI Android splits & build flavors** (see [../docs/INTRANET_BUILD.md](../docs/INTRANET_BUILD.md)):
   - Every native Android library must support all 4 ABIs (`arm64-v8a`, `armeabi-v7a`, `x86`, `x86_64`), enforced by [../scripts/check-android-abis.mjs](../scripts/check-android-abis.mjs).
   - Keep `intranet` and `play` flavor boundaries clean (no self-updater in `play`).
3. **Never commit generated native artifacts or secrets:**
   - `ios/`, `android/`, `modules/*/android/build/`, `modules/gdot-libsignal/android/vendor-m2/`, and `GdotLibSignal.xcframework/` are gitignored.

## Verification commands

```bash
npm run check:android-abis
node scripts/check-android-16kb.mjs --apk <path-to.apk>   # 16 KB native library alignment
npm run security:check
bash modules/gdot-hardware-keys/ios-smoke/run.sh    # macOS with Xcode
bash modules/gdot-tls-pinning/ios-smoke/run.sh      # macOS with Xcode
```
