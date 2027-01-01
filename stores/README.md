# Zustand Stores (UI Preferences & Ephemeral State Only)

## Single Source of Truth Architecture (N4-12)

**SQLCipher (`lib/db/`) is the sole source of truth** for all sensitive and account-scoped chat data:

- **Conversations & groups:** `lib/db/conversation-store.ts`, `lib/db/group-store.ts` (hooks: `useConversations`, `useGroups`)
- **Messages:** `lib/db/message-store.ts` + `lib/chat/message-change-bus.ts` (hook: `useConversationMessages`, UI types: `lib/chat/types.ts`)
- **Reactions:** `lib/db/reaction-store.ts` (hook: `useReactions`)
- **Composer drafts:** `lib/db/draft-store.ts` (hook: `useComposerDraft`)
- **Profile preferences:** `lib/db/profile-store.ts` (hook: `useProfilePrefs`)

Chat lists, contacts, messages, reactions, and unsent drafts **must never** be cached or persisted in Zustand / `AsyncStorage`.

## Remaining Stores in `stores/`

| File | Persistence | Purpose |
| --- | --- | --- |
| `stores/theme-store.ts` | `AsyncStorage` (`smash_theme_palette_v1`) | App theme palette & color scheme |
| `stores/settings-store.ts` | `AsyncStorage` (`smash_settings_v1`) | Non-sensitive app toggle preferences, including keyboard learning (on by default), language, and calendar/digit preferences |
| `stores/media-store.ts` | `AsyncStorage` (`smash_media_prefs_v1`) | Auto-download, autoplay, image/video quality prefs, video recording quality (Original / HD / Standard) |
| `stores/input-store.ts` | `AsyncStorage` (`gdot_composer_prefs_v1`) | `recordMode` (`"voice" \| "video"`) and `recordHintSeen` only (drafts live in SQLCipher; `focusedChatId` is memory-only) |
| `stores/recording-store.ts` | Memory only (not persisted) | Ephemeral hold-to-record UI state (`recordingChatId`, `recordingElapsedMs`, `recordingLocked`) |
| `stores/pir-status-store.ts` | Memory only (not persisted) | Private online status state shown in the UI; cleared on lock/background |
| `stores/reset-all-stores.ts` | — | Registry (`ALL_STORES`) that resets every Zustand store on sign-out/wipe and purges legacy plaintext `AsyncStorage` keys (`smash_chats_v1`, `smash_contacts_v1`, `gdot_messages_store_v1`, etc.) |

> `stores/auth-store.ts` and unused `providers/auth-provider.tsx` were retired in SEC-45; any leftover `smash_auth_v1` phone identifier is migrated into SQLCipher `local_profile` on unlock by `lib/session/legacy-auth-migration.ts` and wiped.

## Rules for Adding a Store

1. Never store or persist messages, chats, contacts, reactions, or drafts in Zustand.
2. Any new Zustand store **must** be registered in `ALL_STORES` in `stores/reset-all-stores.ts` (enforced by `__tests__/ui/sign-out-wipe.test.tsx`).
