/**
 * Ratcheting allow-list for known SQLite full-table-scan query plans on real migrations.
 * Keys are "<label>::<table>" (SQL table aliases resolved to real table names).
 */
export interface SqliteScanAllowlistEntry {
  trackerId: string;
  reason: string;
}

export const SQLITE_SCAN_ALLOWLIST: Readonly<Record<string, SqliteScanAllowlistEntry>> = Object.freeze({
  "conversations.listAll::conversations": {
    trackerId: "PERF-28",
    reason: "No index on conversations(last_message_at DESC); list sort scans conversations.",
  },
  "groups.listGroups::local_groups": {
    trackerId: "PERF-28",
    reason: "No index on local_groups(last_message_at DESC, created_at DESC); list sort scans local_groups.",
  },
  "messages.searchLikeShort::messages": {
    trackerId: "PERF-28",
    reason: "Queries shorter than 3 code points fall back to LIKE '%term%' (cannot use FTS5 trigram index).",
  },
});

export const SQLITE_SCAN_ALLOWLIST_CAPS: Readonly<Record<string, number>> = Object.freeze({
  "PERF-28": 3,
});
