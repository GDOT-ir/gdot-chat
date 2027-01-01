# Detox Android E2E Suite (`N4-24`)

## One-command isolated run

```bash
# First time (or after native plugin changes):
npm run test:e2e:prebuild
npm run test:e2e:build

# Run all 32 E2E suite files against a throwaway Docker Postgres + real GdotChat.Api:
npm run test:e2e:run

# Run a single suite:
npm run test:e2e:run -- e2e/01-auth-pin-lock.e2e.cjs

# Use the local Postgres on 127.0.0.1:5432 instead of Docker (Docker stays the default):
npm run test:e2e:run -- --pg=local e2e/29-near-term-privacy-fixes.e2e.cjs
GDOT_E2E_POSTGRES=local npm run test:e2e:run -- e2e/29-near-term-privacy-fixes.e2e.cjs
```

`npm run test:e2e:run` automatically boots a throwaway `postgres:18-alpine` container (`--label gdot-detox-e2e=1`, never touching your dev DB), builds and starts `GdotChat.Api` in `Testing` env, starts the E2E `peer-bridge` (real Signal/PQXDH/Sender Keys peers), starts Metro, boots `Pixel_10_Pro_XL` if not already running, runs Detox, and tears everything down on exit.

**Local Postgres instead of Docker.** Pass `--pg=local`, or set `GDOT_E2E_POSTGRES=local`, to skip Docker. The runner then creates a throwaway database named `gdot_detox_e2e_<pid>_<random>` on the local Postgres at `127.0.0.1:5432` and points only the API at it. It drops only databases that this run created and whose names match that pattern, and it does this on normal exit, on SIGINT, and on SIGTERM. Any other database name is refused, and existing databases (including `rodin_catalog`) are never touched. `--pg=docker` selects the default explicitly. `--pg=local --pg-local-selftest` creates and drops one such database and exits, without starting the API, Metro, or the emulator.

## Suites
1. `01-auth-pin-lock.e2e.cjs` — Passwordless signup, 24-word recovery code confirmation, PIN setup, cold start, wrong PIN counter, background auto-lock
2. `02-sync-recovery.e2e.cjs` — Mid-sync lock burst & force-kill mid-send/sync recovery
3. `03-direct-messaging.e2e.cjs` — Add contact, E2EE 1:1 send/receive with seeded peer, SQLCipher persistence across restart
4. `04-group-messaging.e2e.cjs` — Create 2 groups, E2EE Sender Keys send, `GroupInfo`, `LastActivityAt` float-to-top ordering
5. `05-privacy-disappearing-duress.e2e.cjs` — Sealed Sender & KT Witness cards, Duress PIN setup & local wipe
6. `06-settings-servers-backup.e2e.cjs` — Server Profiles, Encrypted Backup screen, destructive Sign-Out confirmation modal
7. `07-offline-resilience.e2e.cjs` — Offline outbox queuing & delivery on network restore
8. `08-navigation-smoke.e2e.cjs` — Tabs, Devices, Mesh Diagnostics & repeated lock/unlock stability
9. `09-chats-row-layout.e2e.cjs` — Chats list row layout (avatar above name and preview)
10. `10-request-actions-layout.e2e.cjs` — Message request and group invite action layout
11. `11-live-message-requests.e2e.cjs` — Incoming requests and group invites appear live
12. `12-video-metadata-sanitize.e2e.cjs` — Video metadata removal in 1:1 and group chats
13. `13-composer-error-modal-shadow.e2e.cjs` — Composer error modal shadow in 1:1 and group chats
14. `14-settings-sections.e2e.cjs` — Settings categories and horizontal layout
15. `15-signup-pin-performance.e2e.cjs` — Signup PIN performance, lock, unlock and change PIN
16. `16-chat-room-layout.e2e.cjs` — Chat room bottom bars and first-message layout
17. `17-chats-list-tab-switch.e2e.cjs` — Chats list survives tab switches
18. `18-button-alignment.e2e.cjs` — Button and row content alignment
19. `19-account-export-file.e2e.cjs` — Account export writes its file before sharing
20. `20-change-pin-biometrics.e2e.cjs` — Change PIN keeps the app usable and reports biometric changes
21. `21-group-sync-reconnect.e2e.cjs` — Direct and group chats stay available after reconnecting
22. `21-plain-language-advanced.e2e.cjs` — Plain-language Settings: Advanced and renamed items (also numbered 21)
23. `22-video-recording-quality.e2e.cjs` — Video message recording quality
24. `23-safety-checkup-privacy.e2e.cjs` — Safety checkup, Privacy, and Settings QR
25. `24-placeholder-cleanup.e2e.cjs` — Storage, auto-download, and settings wording
26. `25-lighter-mode.e2e.cjs` — Lighter mode
27. `26-language-picker.e2e.cjs` — Language picker (68 languages)
28. `27-calendar-digits.e2e.cjs` — Calendar and digits setting
29. `28-profile-photo.e2e.cjs` — Encrypted profile photo and privacy controls
30. `29-near-term-privacy-fixes.e2e.cjs` — Near-term privacy fixes (keyboard learning, 1 KiB padding, sealed key shares)
31. `30-anonymous-profile-photo.e2e.cjs` — Anonymous profile photo downloads (capability token)
32. `31-anonymous-attachment-download.e2e.cjs` — Anonymous attachment chunk downloads (capability token)

There are 32 suite files. Two of them start with `21` (`21-group-sync-reconnect` and `21-plain-language-advanced`).

## Notes

- Set `GDOT_E2E_AVD` to use an Android emulator other than `Pixel_10_Pro_XL`.
- With `--pg=local`, the runner connects to the local Postgres as your operating-system user (trust/peer authentication), so no database password is needed.
- If Android shows the **PageSizeMismatchDialog** over the app, the test fails on purpose instead of dismissing it.
- Suites that attach a video use the shared gallery helper `pickGalleryFixture` in `e2e/harness/helpers.cjs`, which selects the test's own generated video in the Android gallery or photo picker. `cleanupStaleGalleryFixtures` removes leftover test videos from earlier runs, and `closeGalleryPickerIfOpen` presses Back if a failed pick leaves the picker in front.
