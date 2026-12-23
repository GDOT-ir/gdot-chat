# lib/AGENTS.md — Crypto, Identity, SQLCipher DB, Sync & Media

Read [../AGENTS.md](../AGENTS.md) first. This guide covers core client logic under `lib/` and state stores under `stores/`.

## Directory map

- `lib/crypto/`, `lib/identity/`, `lib/protocol/` — Native `libsignal` wrappers, PQXDH / Double Ratchet, Sealed Sender, Sender Keys, safety numbers, key transparency.
- `lib/db/` — Encrypted SQLCipher database (`database.native.ts`, `migration-runner.ts`, `migrations/`, `*-store.ts`).
- `lib/chat/`, `lib/services/`, `lib/session/`, `lib/api/`, `lib/auth/` — Messaging pipeline, SignalR/REST sync, session lifecycle, device linking.
- `lib/media/` — E2EE attachment encryption (`.genc`), metadata stripping, upload/download, local cache scrubbing.
- `lib/mesh/`, `lib/federation/`, `lib/backup/`, `lib/history/`, `lib/push/`, `lib/servers/`, `lib/updates/`, `lib/app-gate/`, `lib/intranet/`, `lib/telemetry/`, `lib/version/` — Offline mesh, federation helpers, encrypted backups, history transfer, push, server profiles, app-gate, intranet policy.
- `stores/` — Zustand UI/app state stores (see [../stores/README.md](../stores/README.md)).

## Non-negotiable invariants

1. **Cryptography & libsignal boundaries** (see [../docs/LIBSIGNAL.md](../docs/LIBSIGNAL.md), [../docs/PROTOCOL.md](../docs/PROTOCOL.md)):
   - Production messaging must use native `libsignal` (PQXDH, Sealed Sender, Sender Keys). Never add legacy or unencrypted fallbacks.
   - Verify group tombstones and blocked-sender state on all delivery paths (including offline mesh delivery; see [../docs/MESH.md](../docs/MESH.md)).
2. **DB key vault & memory hygiene (D-03):**
   - Never cache the user's PIN or SQLCipher DB key as long-lived JS strings.
   - Use the native DB-key vault and zeroizable `Uint8Array` buffers (`fill(0)` in `finally` blocks).
   - Keep ordered lock shutdown (`db-operation-gate.ts`) and SQLCipher `secure_delete` intact.
3. **SQLCipher single source of truth & migrations:**
   - Persisted chat, contact, group, attachment, and crypto state belongs in SQLCipher (`lib/db/`), not unencrypted AsyncStorage or plain files.
   - Latest migration is **032** (`lib/db/migrations/032-removal-cosign-requests.ts`). Add new schema changes as `033-<name>.ts`, register them in [db/migration-runner.ts](db/migration-runner.ts), and add a matching `*.sqlite.test.ts` migration test.
4. **Media privacy & metadata stripping** (see [../docs/e2ee-media.md](../docs/e2ee-media.md)):
   - Strip metadata before encrypting: rotated JPEG re-encode, Display P3 ICC replacement / sRGB conversion, MP4 `hdlr`/`stsd`/SEI stripping, PDF/Office sanitization.
   - Scrub plaintext outbox source files after persisting `.genc` ciphertext; resume uploads from ciphertext only.

## Verification commands

```bash
npx vitest run
npx vitest run lib/db/
npx tsc --noEmit
npx eslint . --quiet
npm run security:check
```
