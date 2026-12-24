/**
 * Ratcheting allow-list for banned react-native list components (FlatList / SectionList /
 * VirtualizedList) in app/ and components/.
 *
 * Rules:
 *   - Every entry is keyed by "<relative/path>::<Component>".
 *   - Adding a new entry requires a tracker ID and updating FLATLIST_ALLOWLIST_CAPS.
 *   - Migrating a screen to FlashList v2 MUST also remove its entry and lower the cap.
 */
export interface FlatListAllowlistEntry {
  trackerId: string;
  reason: string;
}

export const FLATLIST_ALLOWLIST: Readonly<Record<string, FlatListAllowlistEntry>> = Object.freeze({
  "app/CreateGroup.tsx::FlatList": {
    trackerId: "PERF-25",
    reason: "Remaining FlatList screen pending migration to FlashList v2.",
  },
  "app/GroupInfo.tsx::FlatList": {
    trackerId: "PERF-25",
    reason: "Remaining FlatList screen pending migration to FlashList v2.",
  },
  "app/add-contact.tsx::FlatList": {
    trackerId: "PERF-25",
    reason: "Remaining FlatList screen pending migration to FlashList v2.",
  },
  "app/blocked-users.tsx::FlatList": {
    trackerId: "PERF-25",
    reason: "Remaining FlatList screen pending migration to FlashList v2.",
  },
  "app/message-requests.tsx::FlatList": {
    trackerId: "PERF-25",
    reason: "Remaining FlatList screen pending migration to FlashList v2.",
  },
});

export const FLATLIST_ALLOWLIST_CAPS: Readonly<Record<string, number>> = Object.freeze({
  "PERF-25": 5,
});
