/**
 * Performance regression guard: captures real SQL executed by production SQLite store methods
 * against the in-process node:sqlite engine with all real migrations, runs EXPLAIN QUERY PLAN,
 * and flags full table scans (SCAN <table>) on non-meta tables.
 */
import type { IDatabase, RunResult, SqlParams } from "@/lib/db/database-types";

export interface CapturedQuery {
  label: string;
  sql: string;
  params: SqlParams;
}

export interface QueryPlanRow {
  id: number;
  parent: number;
  notused: number;
  detail: string;
}

export interface QueryPlanFinding {
  label: string;
  table: string;
  detail: string;
  sql: string;
  key: string; // "<label>::<table>"
}

/** Tiny/virtual/schema tables where SCAN is inherently expected or harmless. */
export const ALLOWED_SCAN_TABLES = new Set([
  "sqlite_master",
  "sqlite_schema",
  "sqlite_sequence",
  "messages_fts",
  "messages_fts_data",
  "messages_fts_idx",
  "messages_fts_content",
  "messages_fts_docsize",
  "messages_fts_config",
  "messages_fts_words",
  "messages_fts_words_data",
  "messages_fts_words_idx",
  "messages_fts_words_content",
  "messages_fts_words_docsize",
  "messages_fts_words_config",
  "schema_migrations",
]);

/**
 * Wraps an IDatabase so every SELECT query (and optionally UPDATE/DELETE) issued by real store
 * code paths is recorded alongside its bound parameters without altering query behavior.
 */
export class SqlCaptureDatabase implements IDatabase {
  private currentLabel = "unlabeled";
  public readonly captured: CapturedQuery[] = [];

  constructor(private readonly inner: IDatabase) {}

  async withLabel<T>(label: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.currentLabel;
    this.currentLabel = label;
    try {
      return await fn();
    } finally {
      this.currentLabel = prev;
    }
  }

  private record(sql: string, params?: SqlParams): void {
    const trimmed = sql.trim();
    if (/^(SELECT|WITH|UPDATE|DELETE)\b/i.test(trimmed)) {
      this.captured.push({
        label: this.currentLabel,
        sql: trimmed,
        params: params ? [...params] : [],
      });
    }
  }

  open(passphrase: string | Uint8Array): Promise<void> {
    return this.inner.open(passphrase);
  }
  close(): Promise<void> {
    return this.inner.close();
  }
  isOpen(): boolean {
    return this.inner.isOpen();
  }
  deleteDatabase(): Promise<void> {
    return this.inner.deleteDatabase();
  }
  run(sql: string, params?: SqlParams): Promise<RunResult> {
    this.record(sql, params);
    return this.inner.run(sql, params);
  }
  getFirst<T>(sql: string, params?: SqlParams): Promise<T | null> {
    this.record(sql, params);
    return this.inner.getFirst<T>(sql, params);
  }
  getAll<T>(sql: string, params?: SqlParams): Promise<T[]> {
    this.record(sql, params);
    return this.inner.getAll<T>(sql, params);
  }
  withTransaction<T>(fn: () => Promise<T>): Promise<T> {
    return this.inner.withTransaction(fn);
  }
}

const SCAN_RE = /^SCAN\s+(?:TABLE\s+)?([A-Za-z_][A-Za-z0-9_]*)(?:\s+AS\s+([A-Za-z_][A-Za-z0-9_]*))?(.*)$/i;

function buildAliasMap(sql: string): Map<string, string> {
  const aliases = new Map<string, string>();
  const re = /\b(?:FROM|JOIN|UPDATE|INTO)\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s+(?:AS\s+)?([A-Za-z_][A-Za-z0-9_]*))?/gi;
  const sqlKeywords = new Set(["WHERE", "ORDER", "GROUP", "LIMIT", "LEFT", "RIGHT", "INNER", "OUTER", "CROSS", "JOIN", "ON", "SET", "VALUES", "SELECT", "UNION"]);
  let match: RegExpExecArray | null;
  while ((match = re.exec(sql)) !== null) {
    const tbl = match[1]!;
    const maybeAlias = match[2];
    if (maybeAlias && !sqlKeywords.has(maybeAlias.toUpperCase())) {
      aliases.set(maybeAlias, tbl);
    }
  }
  return aliases;
}

/**
 * Extracts offending full-table-scan findings from EXPLAIN QUERY PLAN rows.
 *
 * SQLite emits:
 *   - "SCAN messages"                            -> FULL TABLE SCAN (flagged)
 *   - "SCAN m USING INDEX idx_foo"               -> index scan / covering scan (NOT flagged)
 *   - "SCAN messages USING COVERING INDEX ..."   -> covering index scan (NOT flagged)
 *   - "SCAN messages_fts VIRTUAL TABLE ..."      -> FTS virtual table (allowed)
 *   - "SEARCH messages USING INDEX ..."          -> index seek (NOT flagged)
 */
export function findFullTableScans(
  label: string,
  sql: string,
  rows: readonly QueryPlanRow[],
  allowedTables: ReadonlySet<string> = ALLOWED_SCAN_TABLES,
): QueryPlanFinding[] {
  const findings: QueryPlanFinding[] = [];
  for (const row of rows) {
    const detail = row.detail.trim();
    const m = SCAN_RE.exec(detail);
    if (!m) continue;
    const rawTable = m[1]!;
    const table = buildAliasMap(sql).get(rawTable) ?? rawTable;
    const rest = (m[3] ?? "").trim();
    // Index/covering-index scans are fine (e.g. ordered walk using a covering index).
    if (/\bUSING\s+(?:COVERING\s+)?INDEX\b/i.test(rest)) continue;
    // FTS virtual table scans use the inverted index internally.
    if (/\bVIRTUAL\s+TABLE\s+INDEX\b/i.test(rest)) continue;
    // Ignore SQLite internal subqueries/materialized views/constant rows.
    if (allowedTables.has(table) || /^SUBQUERY\b/i.test(table) || /^CONSTANT\b/i.test(table)) continue;
    // Ignore SQLite internal temp B-trees and tiny metadata/FTS tables.
    findings.push({
      label,
      table,
      detail,
      sql: sql.replace(/\s+/g, " ").trim(),
      key: `${label}::${table}`,
    });
  }
  return findings;
}

export async function explainCapturedQueries(
  db: IDatabase,
  captured: readonly CapturedQuery[],
): Promise<QueryPlanFinding[]> {
  const findings: QueryPlanFinding[] = [];
  const seen = new Set<string>();
  for (const q of captured) {
    // Only check SELECT/WITH and UPDATE/DELETE queries from labeled store methods.
    if (q.label === "seed" || q.label === "unlabeled") continue;
    const dedupeKey = `${q.label}::${q.sql.replace(/\s+/g, " ")}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const plan = await db.getAll<QueryPlanRow>(`EXPLAIN QUERY PLAN ${q.sql}`, q.params);
    findings.push(...findFullTableScans(q.label, q.sql, plan));
  }
  return findings;
}
