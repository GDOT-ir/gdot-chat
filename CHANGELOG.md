# Changelog

All notable changes to GDOT Chat are recorded here.

## [Unreleased] - 0.4.0

This entry covers the changes since the last pushed `main` (`origin/main`), including fixes that are not committed yet.

### Features

- 68 languages: English, Persian, and 66 more, with a language picker, right-to-left layout support, and calendar and digit preferences.
- End-to-end encrypted profile photos, with a "Who can see my profile" setting. The default shares them with people you chat with and people in your groups.
- Private online status. It is set to "Nobody" by default. When you share it with contacts, they look it up with private information retrieval (PIR), so the server does not learn which contact is being checked.
- Video message recording quality: Original, HD (default), or Standard.
- Lighter mode, which uses fewer animations and no shadows or blur.
- Plain-language Settings, including an Advanced section, plus a safety checkup and a Privacy screen.
- Change PIN, biometric onboarding, and detection of whether the app lock uses a PIN or a password.

### Privacy & Security

- Messages in 1:1 and group chats are padded to 1 KiB (1024-byte) blocks before encryption.
- Encrypted attachment chunks and profile photos can be downloaded with a download token instead of the account login. This does not hide the downloader's IP address.
- Profile and status keys are sent only through sealed sender.
- A "Keyboard learning and autocorrect" setting. It is on by default; turning it off stops the keyboard from learning or suggesting corrections in messages, search, and profile fields.
- Release builds no longer write app console logs.
- iOS files use complete file protection.
- The server still sees IP addresses. There is no built-in Tor, and Privacy Pass is not implemented. Hiding IP addresses and who talks to whom is a long-term goal.

### Fixes

- If fetching pending messages fails for a temporary reason, sync retries on its own, starting after 5 seconds and backing off up to 30 seconds. The retry is cancelled when sync stops or the app goes to the background.
- A `react-native-tab-view` patch keeps every bottom-tab page composed, so a tab that is not shown no longer leaves an empty page on top of the Chats tab that swallows taps.
- Video message bubbles ignore errors from play, pause, and seek commands sent after the native video view is gone. Those errors used to open the development error overlay over the composer.
- In group chats, the receipt line under your own text message is hidden until you tap the bubble. Screen readers still hear the receipt.
- The Chats list stays at the top when a new row, such as a group invite, is added above the first row while you are already at the top.
- The selected video quality option now has a test ID (`video-quality-<quality>-selected`) so tests can find it.
- Message-request and group-invite rows that arrive at the top of the Chats list now open when tapped. FlashList shifted the list after the new row was added, which left the row drawn above the area that receives taps; the list now scrolls back to the top again shortly after, unless you are scrolling.

### Operators/Server

- The server targets .NET 11. Local and production Compose use PostgreSQL 18.
- Object storage is RustFS instead of MinIO. The Compose service name `minio` and the `MINIO_ROOT_*` and `Minio:*` names are unchanged.
- Private online status uses a separate Rust PIR sidecar (`pir/`), enabled by default (`PirStatus:Enabled`). It is not part of the production Compose file.
- Anonymous download routes: `GET /v1/attachments/{id}/chunks/{index}/anonymous` and `GET /v1/profile-photos/{blobId}/anonymous`, authorized by `X-Gdot-Download-Token`.
- Release Android builds allow HTTPS only. Debug builds allow plain HTTP only for `localhost`, `127.0.0.1`, and `10.0.2.2`.

### Developer

- New `CHANGELOG.md`, and documentation updated to match the current code.
- The in-app privacy policy is updated and still marked as a draft. It is English only.
- The E2E runner can use a local Postgres with `--pg=local`. There are 32 E2E suite files.
- E2E suites share a gallery helper that picks the test's own generated video, and stale gallery fixtures from earlier runs are cleaned up.
- The E2E peer bridge sends group messages through the group sender-key path.
- Android release builds and CI check 16 KB native library alignment.
- Dependency patches live in `patches/` and are applied by `patch-package` on `npm install`.
