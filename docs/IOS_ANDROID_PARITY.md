# iOS vs Android Parity Matrix (D-01)

This document tracks platform parity across all 8 native Expo modules, config plugins, app-layer guards, and CI workflows in `gdot-chat`.

> **Hardware verification note:** Android is verified on JVM unit tests and physical Android hardware. iOS Swift code and smoke tests run on macOS (`swiftc` + Apple Silicon Secure Enclave + OpenSSL X.509 tests), while full `xcodebuild` / `LibSignalClient.xcframework` linking and on-device iPhone verification require a full Xcode host / physical iPhone.

---

## Module Parity Overview

| Area / Module | Android | iOS | Status |
| --- | --- | --- | --- |
| `gdot-hardware-keys` & D-03 native DB-key vault | Keystore/StrongBox/TEE + Argon2id/scrypt/HKDF/AES-GCM | Secure Enclave/Keychain + Argon2id/scrypt/HKDF/AES-GCM + `kSecAttrSynchronizable: false` | Parity (verified by `ios-smoke/run.sh`) |
| `gdot-tls-pinning` | OkHttp interceptor on `fetch`/XHR/SignalR WebSocket + `TlsProbe.kt` | `GdotPinnedURLProtocol` via `RCTSetCustomNSURLSessionConfigurationProvider` + SocketRocket `SRWebSocket`/`SRSecurityPolicy` swizzle + real ASN.1 DER X.509 probe parser + `GdotTlsPinningBridge` | Parity (DER/SecTrust verified by `ios-smoke/run.sh`; device pending) |
| `gdot-libsignal` | Official `libsignal-client` 0.109.3 JNI | All 13 session, Sender Key, and Sealed Sender Swift bindings implemented inside `#if canImport(LibSignalClient)` mirroring `GdotLibSignalModule.kt` | Code parity (requires Xcode + `LibSignalClient` XCFramework to link/run on iOS) |
| `gdot-background-sync` | Persistent `dataSync` foreground WebSocket + P2-02 expiry reaper | Launch-time `BGTaskScheduler` registration (`ExpoAppDelegateSubscriber`), Keychain-persisted wake credentials (`AfterFirstUnlockThisDeviceOnly`, non-synchronizable), SPKI-pinned wake checks via `GdotTlsPinningBridge` (fail-closed on HTTPS), P2-02 expiry reaper, privacy-safe generic local alerts | Parity within OS limits |
| Backup exclusion | `android:allowBackup="false"` + `data_extraction_rules.xml` | `GdotHardwareKeysAppDelegateSubscriber` marks `Documents/` and `Library/Application Support/` with `isExcludedFromBackup = true` at launch | Parity |
| Screen capture / recording | `FLAG_SECURE` (blocks screenshots, recording, switcher snapshot) | `ScreenCaptureProtector`: secure `UITextField` layer + `UIScreen.isCaptured` recording overlay + `onScreenshotTaken` event; enabled for both `screenSecurity` toggle and `switcherCover` | Best-possible iOS parity |
| Push transport & entitlements | FCM / direct WS fallback | Env-gated `aps-environment` entitlement (`GDOT_IOS_APS_ENV=development\|production`, omitted when unset for unsigned Simulator CI) + runtime `createExpoApnsAdapter()` in `lib/push/push-transport.ts` | Parity (APNs key required for production push) |
| Profile-switch reload | Process restart via launch intent | In-process `RCTTriggerReloadCommandListeners` returning `Bool`, with user alert fallback when `false` | Parity within OS limits |
| `gdot-encrypted-media` | Streaming AES-GCM ExoPlayer | Streaming AES-GCM AVAssetResourceLoader | Parity |
| `gdot-mesh` | LAN/mDNS + BLE GATT + Wi-Fi Direct / Classic BT | LAN/Bonjour + BLE GATT + MultipeerConnectivity | Interoperable on LAN & BLE |
| `gdot-apk-updater` | Signed APK sideload self-updater | Returns `isSupported() = false` (App Store / TestFlight only) | Inherent OS difference |
| `gdot-pir` | Native PIR client for private online status (Rust library) | Native PIR client for private online status (Rust XCFramework) | Both platforms have native code; not re-verified for this table |
| Camera / EXIF / ICC | EXIF/GPS strip + sRGB normalization | EXIF/GPS/HEIC strip + sRGB normalization | Parity |
| CI native smoke tests | JVM / Gradle tests in `android.yml` | `ios-smoke/run.sh` for both `gdot-hardware-keys` and `gdot-tls-pinning` + `swiftc -parse` in `ios.yml` | Parity |

---

## Fixes Completed in D-01 (`1A–10A`)

1. **1A — Global iOS TLS Pinning + Real DER Probe Parsing (`modules/gdot-tls-pinning/ios/`)**
   - Made `PinTable`, `NativePinEntry`, `NativePinFailure`, and `PinnedURLSessionDelegate` `public`, with a shared `evaluateTrust(_:host:port:pinTable:)` and `isAllowedRedirect(from:to:pinTable:)`.
   - Added `GdotPinnedURLProtocol` (with a dedicated `PinnedProtocolSessionProxy` routing callbacks and preventing recursion) and `GdotTlsPinningObjCBridge` wiring `RCTSetCustomNSURLSessionConfigurationProvider` for `fetch`/XHR plus runtime `SRWebSocket`/`SRSecurityPolicy` hooks for SignalR WebSockets.
   - Added `GdotTlsPinningBridge` (`@objc(GdotTlsPinningBridge)`) so sibling native modules obtain SPKI-pinned `URLSession` instances without a circular Pod dependency.
   - Registered `GdotTlsPinningAppDelegateSubscriber` in `expo-module.config.json` for launch-time installation.
   - Implemented full ASN.1 DER X.509 metadata parsing in `PinTable.swift` (RFC 4514 `subject`/`issuer` DNs, BasicConstraints OID `2.5.29.19` `isCa`, and UTCTime/GeneralizedTime `notAfter` in Unix epoch ms) and wired it into `ProbeSessionDelegate`.
   - Added `modules/gdot-tls-pinning/ios-smoke/run.sh` using real ephemeral OpenSSL CA + leaf certificates and `SecTrust` evaluation.

2. **2A — Full Swift `LibSignalClient` Bindings (`modules/gdot-libsignal/ios/GdotLibSignalModule.swift`)**
   - Implemented `SnapshotSignalProtocolStore` conforming to `IdentityKeyStore`, `PreKeyStore`, `SignedPreKeyStore`, `KyberPreKeyStore`, `SessionStore`, and `SenderKeyStore`, recording all snapshot mutations identically to `GdotLibSignalModule.kt`.
   - Implemented all 13 previously-stubbed methods (`processPreKeyBundle`, `signalEncrypt`, `signalDecrypt`, `signalDecryptPreKey`, `createSenderKeyDistributionMessage`, `processSenderKeyDistributionMessage`, `groupEncrypt`, `groupDecrypt`, `validateSenderCertificate`, `sealedSenderEncryptMessage`, `sealedSenderEncrypt`, `sealedSenderMultiRecipientEncrypt`, `sealedSenderDecryptMessage`) plus `hasCurrentSessionState`, serialized behind `mutationLock`, with clean `#else` errors when `LibSignalClient` is not linked.

3. **3A — Launch-Time `BGTaskScheduler.register` (`modules/gdot-background-sync/ios/`)**
   - Added `GdotBackgroundSyncAppDelegateSubscriber` registered in `expo-module.config.json` so `BGTaskScheduler.shared.register(forTaskWithIdentifier:using:launchHandler:)` runs before `didFinishLaunchingWithOptions` returns.
   - Extracted shared idempotent `GdotBackgroundSyncCoordinator`.

4. **4A — Pinned Background Sync + Keychain Cold-Wake Credentials + Local Alerts**
   - `GdotBackgroundSyncCoordinator` obtains a pinned `URLSession` via `GdotTlsPinningBridge` and fails closed for HTTPS if the bridge is unavailable.
   - Persists narrow wake credentials in Keychain with `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` and `kSecAttrSynchronizable: false`; wipes them on `stopService()`.
   - Posts a generic coalescing local notification (`"GDOT Chat"` / `"New encrypted message"`, no sender/content) when pending envelopes arrive while the app is not active, in addition to emitting `onBackgroundSyncWake` when JS is alive.

5. **5A — iOS iCloud / Finder Backup Exclusion**
   - Added `GdotHardwareKeysAppDelegateSubscriber` (registered in `expo-module.config.json`) to set `isExcludedFromBackup = true` on both `Documents/` and `Library/Application Support/` at launch.

6. **6A — iOS Screen Capture & Screen Recording Protection**
   - Added `ScreenCaptureProtector` in `GdotHardwareKeysModule.swift` combining `UIScreen.isCaptured` recording overlay, secure `UITextField` canvas sublayer hosting while blocked, and `onScreenshotTaken` event emission on `UIApplication.userDidTakeScreenshotNotification`.
   - Removed the Android-only gate in `lib/providers/app-lock-provider.tsx` for both `screenSecurity` and `switcherCover` (preserving `defaultLockPrefs("ios").screenSecurity === false` for existing D6 contract compatibility while keeping the toggle live and recovery screens always protected).
   - Updated the Settings helper text in `components/identity/app-lock-card.tsx`.

7. **7A — Explicit `kSecAttrSynchronizable: false` in `HardwareKeyStore.swift`**
   - Added `kSecAttrSynchronizable as String: false` to `saveBiometricSecret`'s Keychain add query to explicitly prevent iCloud Keychain synchronization.

8. **8A — Env-Gated `aps-environment` Entitlement & APNs Adapter**
   - Added `patchIosEntitlementsPlist` + `withEntitlementsPlist` in `plugins/with-gdot-ios-permissions.js`, emitting `aps-environment` only when `GDOT_IOS_APS_ENV` is `development` or `production` (omitted when unset so unsigned Simulator CI builds keep passing; throws on invalid values).
   - Added `createExpoApnsAdapter()` in `lib/push/push-transport.ts` (dynamically loading `expo-notifications` only on physical iOS devices, cleanly falling back to no-op otherwise), forwarded `platform` into `deps.api.setPushToken(token, platform)`, and wired it into `lib/services/app-services.ts`.

9. **9A — iOS Profile Switch `restartApp()` Reload + JS Fallback**
   - Wired `GdotTlsPinningModule.restartApp()` to `RCTTriggerReloadCommandListeners` on the main thread, returning `Bool`.
   - Updated `modules/gdot-tls-pinning/src/types.ts` (`restartApp(): boolean | void`), `lib/servers/tls-pinning.ts` (`nativeRestartApp()` preserves `false`), and `lib/providers/auth-provider.tsx` (shows a user-facing restart alert when `restartApp()` returns `false`).

10. **10A — iOS CI Native Swift Smoke Tests**
    - Updated `.github/workflows/ios.yml` to run `modules/gdot-hardware-keys/ios-smoke/run.sh`, `modules/gdot-tls-pinning/ios-smoke/run.sh`, and `swiftc -parse` across all modified iOS Swift modules.
    - Also updated `modules/gdot-hardware-keys/ios-smoke/run.sh` to include `GdotNativeKeyVault.swift`, `NativeArgon2id.swift`, and `NativeScrypt.swift` (fixing a pre-existing build break left by D-03).

---

## Inherent OS Differences (Cannot Be Identical)

1. **Self-updater (`gdot-apk-updater`):** Apple forbids sideloaded app updates. iOS returns `isSupported() = false` and updates ship through App Store / TestFlight.
2. **Background sync scheduling:** Android allows a persistent `dataSync` foreground WebSocket service. iOS restricts background execution to OS-scheduled `BGAppRefreshTask` wakes and silent APNs pushes.
3. **Offline mesh P2P transports:** Android uses Wi-Fi Direct / Classic Bluetooth in addition to LAN and BLE GATT; iOS uses Apple `MultipeerConnectivity` in addition to LAN/Bonjour and BLE GATT. LAN and BLE GATT interoperate across both platforms.
4. **Hard screenshot blocking:** Android provides kernel/window-level `FLAG_SECURE`. iOS offers no public API to completely forbid system screenshots; GDOT applies the strongest supported combination (secure `UITextField` layer, `UIScreen.isCaptured` recording overlay, app switcher cover, and `onScreenshotTaken` warning events).
5. **Process self-relaunch:** iOS forbids apps from terminating and relaunching themselves. Profile switches trigger an in-process React Native JS reload (`RCTTriggerReloadCommandListeners`) with a manual restart prompt if reload is unavailable.
