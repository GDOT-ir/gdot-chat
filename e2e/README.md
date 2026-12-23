# Detox Android E2E Suite (`N4-24`)

## One-command isolated run

```bash
# First time (or after native plugin changes):
npm run test:e2e:prebuild
npm run test:e2e:build

# Run all 8 E2E suites against a throwaway Docker Postgres + real GdotChat.Api:
npm run test:e2e:run

# Run a single suite:
npm run test:e2e:run -- e2e/01-auth-pin-lock.e2e.cjs
```

`npm run test:e2e:run` automatically boots a throwaway `postgres:18-alpine` container (`--label gdot-detox-e2e=1`, never touching your dev DB), builds and starts `GdotChat.Api` in `Testing` env, starts the E2E `peer-bridge` (real Signal/PQXDH/Sender Keys peers), starts Metro, boots `Pixel_10_Pro_XL` if not already running, runs Detox, and tears everything down on exit.

## Suites
1. `01-auth-pin-lock.e2e.cjs` — Passwordless signup, 24-word recovery code confirmation, PIN setup, cold start, wrong PIN counter, background auto-lock
2. `02-sync-recovery.e2e.cjs` — Mid-sync lock burst & force-kill mid-send/sync recovery
3. `03-direct-messaging.e2e.cjs` — Add contact, E2EE 1:1 send/receive with seeded peer, SQLCipher persistence across restart
4. `04-group-messaging.e2e.cjs` — Create 2 groups, E2EE Sender Keys send, `GroupInfo`, `LastActivityAt` float-to-top ordering
5. `05-privacy-disappearing-duress.e2e.cjs` — Sealed Sender & KT Witness cards, Duress PIN setup & local wipe
6. `06-settings-servers-backup.e2e.cjs` — Server Profiles, Encrypted Backup screen, destructive Sign-Out confirmation modal
7. `07-offline-resilience.e2e.cjs` — Offline outbox queuing & delivery on network restore
8. `08-navigation-smoke.e2e.cjs` — Tabs, Devices, Mesh Diagnostics & repeated lock/unlock stability
