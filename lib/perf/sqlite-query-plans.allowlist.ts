/**
 * Ratcheting allow-list for known SQLite full-table-scan query plans on real migrations.
 * Keys are "<label>::<table>" (SQL table aliases resolved to real table names).
 */
export interface SqliteScanAllowlistEntry {
  trackerId: string;
  reason: string;
}

export const SQLITE_SCAN_ALLOWLIST: Readonly<Record<string, SqliteScanAllowlistEntry>> = Object.freeze({});

export const SQLITE_SCAN_ALLOWLIST_CAPS: Readonly<Record<string, number>> = Object.freeze({});
