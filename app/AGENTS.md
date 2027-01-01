# app/AGENTS.md — Screens & UI (`app/` and `components/`)

Read [../AGENTS.md](../AGENTS.md) first. This guide covers Expo Router screens in `app/` and reusable UI components in `components/`.

## Structure

- `app/` — Expo Router routes: `(auth)/`, `(tabs)/`, `ChatRoom.tsx` (1:1 chat), `GroupRoom.tsx` (group chat), `lock.tsx`, `safety-number.tsx`, `devices.tsx`, `device-policy.tsx`, `backup*.tsx`, `history-transfer.tsx`, `mesh-diagnostics.tsx`, `servers.tsx`, `message-requests.tsx`, `blocked-users.tsx`, etc.
- `components/` — Shared bubbles, composer, lock/keypad, privacy cover, reactions, federation/identity/mesh/backup cards.
- `stores/` — Zustand stores consumed by screens (see [../stores/README.md](../stores/README.md)); persisted domain data still lives in SQLCipher (see [../lib/AGENTS.md](../lib/AGENTS.md)).

## Non-negotiable UI invariants

1. **Strict theme token rule (zero hardcoded colors):**
   - Never write hardcoded `#hex`, `rgb()`, or `rgba()` color literals in `app/` or `components/`.
   - Always read colors from `useColors()` tokens. This is enforced automatically by [../__tests__/ui/theme-cleanup.test.tsx](../__tests__/ui/theme-cleanup.test.tsx).
2. **1:1 and Group chat room parity:**
   - [ChatRoom.tsx](ChatRoom.tsx) and [GroupRoom.tsx](GroupRoom.tsx) must stay in feature and security parity (composer behavior, attachment flows, reactions, read/delivery states, safety notices, disappearing timers, mesh/own-sync handling).
   - Verify parity with [../__tests__/ui/chat-room-parity.test.tsx](../__tests__/ui/chat-room-parity.test.tsx).
3. **Lock screen & PIN hygiene:**
   - [lock.tsx](lock.tsx) and PIN keypads must keep PIN entry byte-only / zeroizable without logging or storing plaintext PIN strings in state or telemetry.
   - Respect idle-lock and recorder-lock-exemption behavior covered by `__tests__/ui/lock-screen.test.tsx` and `__tests__/ui/auto-lock-provider.test.tsx`.
4. **No secret or plaintext leakage in UI logs/telemetry:**
   - Never log message bodies, keys, PINs, or attachment plaintexts in `console.*` or crash telemetry.
5. **Translated UI text:**
   - User-visible strings go through `t()` from `lib/i18n`, not hardcoded English. See [../locales/sources/README.md](../locales/sources/README.md).
6. **Chat UI behavior to preserve:**
   - In group chats, the delivery/read receipt line under your own text message stays hidden until you tap that bubble. Screen readers still get the receipt from the bubble's accessibility label.
   - The Chats list stays at the top when a new row (for example a new group invite) is inserted above the first row while the user is already at the top (`hooks/use-chats-list-top-pin.ts`).

## Verification commands

```bash
npm run test:ui
npx jest --config jest.config.cjs __tests__/ui/theme-cleanup.test.tsx __tests__/ui/chat-room-parity.test.tsx
npx tsc --noEmit
npx eslint . --quiet
```
