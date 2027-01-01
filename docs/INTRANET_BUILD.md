# Local & Intranet Android Release Builds

GDOT-chat is designed to build and ship with **zero cloud build servers** (no EAS Cloud) and **zero required foreign runtime dependencies**.

## 1. Key Custody Rules

- Keep your Android release keystore **outside** the git repository (default: `~/gdot-keys/gdot-release.keystore`).
- Both `tools/build/generate-release-keystore.sh` and `tools/build/build-release-apk.sh` **refuse** to read or write any keystore located inside a git working tree.
- `.gitignore` blocks `*.keystore`, `*.jks`, `*.p12`, `*.pfx`, `*.pem`, `*.key`, and `.gdot-release-signing.properties`.
- Back up your release keystore and its passwords offline (e.g. an encrypted USB drive or password manager). Android will refuse to upgrade installed copies of GDOT-chat if future APKs are signed with a different key.

## 2. Generate a Release Keystore (one-time)

```bash
tools/build/generate-release-keystore.sh
```

By default this creates a 4096-bit RSA PKCS12 keystore at `~/gdot-keys/gdot-release.keystore` with alias `gdot-release` and prints its SHA-256 certificate fingerprint. You can pass a custom path or alias:

```bash
tools/build/generate-release-keystore.sh ~/gdot-keys/custom-release.keystore --alias gdot-release
```

## 3. Configure Release Signing

Release builds **fail closed** if signing credentials are missing—Gradle will never silently fall back to `debug.keystore`. Debug builds (`assembleDebug`) continue to work normally without a release keystore.

Supply the four signing values either as environment variables:

```bash
export GDOT_RELEASE_STORE_FILE="$HOME/gdot-keys/gdot-release.keystore"
export GDOT_RELEASE_KEY_ALIAS="gdot-release"
export GDOT_RELEASE_STORE_PASSWORD="<store-password>"
export GDOT_RELEASE_KEY_PASSWORD="<key-password>"
```

Or in an external properties file outside the repo (`~/.gdot-release-signing.properties`, `chmod 600`):

```properties
GDOT_RELEASE_STORE_FILE=/Users/<you>/gdot-keys/gdot-release.keystore
GDOT_RELEASE_KEY_ALIAS=gdot-release
GDOT_RELEASE_STORE_PASSWORD=<store-password>
GDOT_RELEASE_KEY_PASSWORD=<key-password>
```

You can verify your configuration without invoking Gradle:

```bash
tools/build/build-release-apk.sh --check-only
```

## 4. Build & Verify the Signed Release APK

```bash
tools/build/build-release-apk.sh
```

This runs `./gradlew assembleIntranetRelease` (the `intranet` product flavor: direct APK with the self-updater; the `play` flavor — `./gradlew bundlePlayRelease` — omits `REQUEST_INSTALL_PACKAGES` and the update FileProvider), verifies the APK signature via `apksigner verify --print-certs` (automatically checking `PATH` and `$ANDROID_HOME/build-tools`), checks 16 KB native library alignment with `scripts/check-android-16kb.mjs`, and prints each APK path and SHA-256 checksum. Other options: `--check-only` (verify signing config, libsignal hashes, and ABI support without building) and `--from-apk-dir <dir>` (skip Gradle and collect, verify, and stage APKs that were already built in `<dir>`).

**Per-ABI APKs (PERF-08):** the release build is split into four ABI-specific APKs (`arm64-v8a`, `armeabi-v7a`, `x86_64`, `x86`) plus a universal APK, written to `android/app/build/outputs/apk/intranet/release/`. The script stages them as `gdot-chat-<versionCode>-<abi>.apk` and `gdot-chat-<versionCode>.apk` (the names `UpdatesController` serves); use `--out-dir <dir>` and `--version-code <N>` to control staging. Before building it runs `npm run check:android-abis` (`scripts/check-android-abis.mjs`), which fails if any native library is missing an ABI; skip with `--skip-abi-check` only for debugging. Override target ABIs with `-PgdotSplitAbis=...`. Play (`bundle*`) builds do not use ABI splits because Google Play splits the AAB itself.

## 5. Offline / Air-Gapped Builds

Once your npm and Gradle caches have been warmed on a connected machine:

1. **JavaScript dependencies:** install strictly from the local cache using the pinned lockfile:
   ```bash
   npm ci --offline
   ```
2. **Android Gradle build:** pass `--offline` to avoid any network contact during compilation:
   ```bash
   tools/build/build-release-apk.sh --offline
   ```
3. **Server (.NET) dependencies:** pre-populate a local NuGet directory and restore offline:
   ```bash
   dotnet restore --source /path/to/local-nuget-cache --no-cache
   ```

## 6. Android Auto Backup & Local-Only Backup Policy

- `plugins/with-gdot-intranet.js` sets `android:allowBackup="false"` and `android:fullBackupContent="false"` and strips leftover `expo.modules.updates.*` manifest metadata so Android never uploads app data to Google Drive.
- Encrypted backups are handled solely by GDOT-chat's own backup flow. In **Settings → Intranet & local-only**, users can enable **Keep backups on this phone only** to restrict backups strictly to local device storage and block the Android share sheet / cloud apps.

## 7. Offline Update Signing & Self-Hosted Distribution

1. **Generate an offline Ed25519 update-signing keypair** (outside the git repo, defaulting to `~/gdot-keys/`):
   ```bash
   tools/updates/init-update-key.sh ~/gdot-keys/gdot-update-signing.key
   ```
   Copy the printed `EXPO_PUBLIC_UPDATE_SIGNING_PUBKEY=<base64>` into your local release build environment.
2. **Sign a built release APK:**
   ```bash
   tools/updates/sign-release.sh \
     --apk /path/to/gdot-chat-4.apk \
     --version-name 0.4.0 \
     --version-code 4 \
     --key ~/gdot-keys/gdot-update-signing.key \
     --notes "Release notes" \
     --out /path/to/updates-dir/manifest.json
   ```
3. **Host on your server:** copy `manifest.json` and `gdot-chat-4.apk` into the server's `Updates:Directory` (`Updates__Directory=/var/gdot/updates`). Never place the private signing key on the server.

## 8. Samsung Galaxy S23+ Real-Phone Verification Checklist

Run these checks on your S23+ after building a locally signed release APK (`tools/build/build-release-apk.sh`):
1. **LAN-only / zero-external-internet test:** disconnect WAN (keep phone and server on the same LAN/Wi-Fi). Verify login, 1:1 and group messaging, media send/receive, and update check all succeed with zero external DNS/HTTP calls.
2. **Samsung One UI 30-minute sleep test:** in **Settings -> Background delivery**, tap **Allow unrestricted battery** (and confirm *Settings -> Apps -> GDOT-chat -> Battery -> Unrestricted*). Lock the phone for 30 minutes, send a message from a second device, and verify a `"New encrypted message"` notification arrives without disclosing sender or text.
3. **Simulated Google-blocked fallback:** in `Auto` mode (with FCM unconfigured or blocked), confirm status reads `Active: Direct / Intranet WebSocket` and messages arrive without loss; toggle `Direct / Intranet` and `Off` to verify service start/stop.
4. **Sideloaded signed update & tamper rejection:** host a signed manifest (`versionCode` higher than installed) in `Updates:Directory`, tap **Check for updates -> Download -> Install** in Settings (and verify the `426 Update required` screen's **Check & Download Update** button). Then flip 1 byte in the hosted APK without re-signing and confirm the app rejects it with a SHA-256 error and deletes the cached file.

### 8.1 Pinned `libsignal` Offline Mirror

Before running an air-gapped Android build, verify (and optionally export) the pinned `org.signal:libsignal-{android,client}:0.109.3` Maven artifacts:

```bash
tools/build/verify-libsignal-hashes.sh --export-m2 ~/gdot-vendor-m2
GDOT_LIBSIGNAL_M2=~/gdot-vendor-m2 tools/build/build-release-apk.sh --offline
```

See [`docs/LIBSIGNAL.md`](./LIBSIGNAL.md) for SHA-256 pinning and AGPL-3.0-only license details.

## 9. iOS Builds

iOS release builds (TLS pinning, `GDOT_IOS_APS_ENV` for the APNs environment, `LibSignalClient` XCFramework) are covered in [IOS_ANDROID_PARITY.md](IOS_ANDROID_PARITY.md).
