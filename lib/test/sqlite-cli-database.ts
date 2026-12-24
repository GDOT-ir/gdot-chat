/**
 * Test-only IDatabase over a real SQLite engine on a temp file, so schema migrations and store SQL
 * (including FTS5 trigram and foreign keys) run against real SQLite in vitest and Jest (expo-sqlite
 * / SQLCipher need a device).
 *
 * Uses Node's built-in `node:sqlite` (one persistent `DatabaseSync` handle per instance) when
 * available so migrations run in-process instead of spawning a `sqlite3` CLI subprocess per SQL
 * statement. Falls back to the system `sqlite3` CLI if `node:sqlite` is unavailable (or when
 * `{ engine: "cli" }` is requested). No SQLCipher (the passphrase is ignored) — tests only.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { IDatabase, RunResult, SqlParams } from "@/lib/db/database-types";

type SqliteModule = typeof import("node:sqlite");
type SqliteHandle = InstanceType<SqliteModule["DatabaseSync"]>;
type Bindable = string | number | null | Uint8Array;

function loadNodeSqlite(): SqliteModule | null {
  try {
    const getBuiltin = (process as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
    const mod = getBuiltin?.("node:sqlite") as SqliteModule | undefined;
    return mod?.DatabaseSync ? mod : null;
  } catch {
    return null;
  }
}

const nodeSqlite = loadNodeSqlite();

function toBindable(v: SqlParams[number]): Bindable {
  if (v === null || v === undefined) return null;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new Error(`non-finite SQL number: ${v}`);
    return v;
  }
  if (v instanceof Uint8Array) return v;
  return String(v);
}

function literal(v: SqlParams[number]): string {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "boolean") return v ? "1" : "0";
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new Error(`non-finite SQL number: ${v}`);
    return String(v);
  }
  if (v instanceof Uint8Array) return `X'${Buffer.from(v).toString("hex")}'`;
  return `'${String(v).replace(/'/g, "''")}'`;
}

export function inlineParams(sql: string, params: SqlParams = []): string {
  let i = 0;
  let out = "";
  let inStr = false;
  for (const ch of sql) {
    if (ch === "'") inStr = !inStr;
    if (ch === "?" && !inStr) {
      if (i >= params.length) throw new Error(`missing SQL parameter #${i + 1} in: ${sql}`);
      out += literal(params[i++]!);
    } else out += ch;
  }
  if (i !== params.length) throw new Error(`${params.length} params for ${i} placeholders in: ${sql}`);
  return out;
}

type Cell = string | number | Uint8Array | null;

/** Parse one `.mode quote` value list (comma separated, rows newline separated). */
export function parseQuoteRows(text: string): Cell[][] {
  const rows: Cell[][] = [];
  let row: Cell[] = [];
  let i = 0;
  const n = text.length;
  const endRow = () => {
    rows.push(row);
    row = [];
  };
  while (i < n) {
    const ch = text[i]!;
    if (ch === "\n") {
      endRow();
      i++;
      continue;
    }
    if (ch === ",") {
      i++;
      continue;
    }
    if (ch === "'") {
      let s = "";
      i++;
      while (i < n) {
        if (text[i] === "'" && text[i + 1] === "'") {
          s += "'";
          i += 2;
        } else if (text[i] === "'") {
          i++;
          break;
        } else s += text[i++];
      }
      row.push(s);
      continue;
    }
    if ((ch === "X" || ch === "x") && text[i + 1] === "'") {
      const end = text.indexOf("'", i + 2);
      row.push(new Uint8Array(Buffer.from(text.slice(i + 2, end), "hex")));
      i = end + 1;
      continue;
    }
    let j = i;
    while (j < n && text[j] !== "," && text[j] !== "\n") j++;
    const tok = text.slice(i, j);
    row.push(tok === "NULL" ? null : Number(tok));
    i = j;
  }
  if (row.length) endRow();
  return rows;
}

export interface SqliteCliDatabaseOptions {
  /** `"auto"` (default) uses in-process `node:sqlite` when available; `"cli"` forces `sqlite3`. */
  engine?: "auto" | "cli";
}

export class SqliteCliDatabase implements IDatabase {
  private readonly dir = mkdtempSync(join(tmpdir(), "gdot-sqlite-"));
  private readonly file = join(this.dir, "test.db");
  private readonly useNodeSqlite: boolean;
  private db: SqliteHandle | null = null;
  private txDepth = 0;
  private opened = false;

  constructor(options: SqliteCliDatabaseOptions = {}) {
    this.useNodeSqlite = options.engine !== "cli" && nodeSqlite !== null;
  }

  private ensureDir(): void {
    if (!existsSync(this.dir)) mkdirSync(this.dir, { recursive: true });
  }

  private ensureConnection(): SqliteHandle {
    if (this.db) return this.db;
    this.ensureDir();
    this.db = new nodeSqlite!.DatabaseSync(this.file);
    return this.db;
  }

  private execCli(sql: string): string {
    this.ensureDir();
    return execFileSync("sqlite3", ["-bail", "-cmd", ".headers on", "-cmd", ".mode quote", this.file], {
      input: sql.trim().endsWith(";") ? sql : `${sql};`,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    });
  }

  async open(): Promise<void> {
    if (this.useNodeSqlite) this.ensureConnection();
    this.opened = true;
  }

  async close(): Promise<void> {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
    this.txDepth = 0;
    this.opened = false;
  }

  isOpen(): boolean {
    return this.opened;
  }

  async deleteDatabase(): Promise<void> {
    await this.close();
    rmSync(this.dir, { recursive: true, force: true });
  }

  async run(sql: string, params?: SqlParams): Promise<RunResult> {
    if (this.useNodeSqlite) {
      const db = this.ensureConnection();
      if (params && params.length > 0) {
        const res = db.prepare(sql).run(...params.map(toBindable));
        return { changes: Number(res.changes), lastInsertRowId: Number(res.lastInsertRowid) };
      }
      db.exec(sql);
      const row = db.prepare("SELECT changes() AS c, last_insert_rowid() AS r").get() as
        | { c?: number; r?: number }
        | undefined;
      return { changes: Number(row?.c ?? 0), lastInsertRowId: Number(row?.r ?? 0) };
    }
    const out = this.execCli(`${inlineParams(sql, params)};\nSELECT changes() AS c, last_insert_rowid() AS r;`);
    const rows = parseQuoteRows(out.trim());
    const last = rows[rows.length - 1] ?? [0, 0];
    return { changes: Number(last[0] ?? 0), lastInsertRowId: Number(last[1] ?? 0) };
  }

  async getAll<T>(sql: string, params?: SqlParams): Promise<T[]> {
    if (this.useNodeSqlite) {
      const db = this.ensureConnection();
      const rows = db.prepare(sql).all(...(params ?? []).map(toBindable)) as Record<string, unknown>[];
      return rows.map((r) => ({ ...r }) as T);
    }
    const out = this.execCli(inlineParams(sql, params));
    if (!out.trim()) return [];
    const [header, ...rows] = parseQuoteRows(out.replace(/\n$/, ""));
    const cols = (header ?? []).map(String);
    return rows.map((r) => Object.fromEntries(cols.map((c, k) => [c, r[k] ?? null])) as T);
  }

  async getFirst<T>(sql: string, params?: SqlParams): Promise<T | null> {
    return (await this.getAll<T>(sql, params))[0] ?? null;
  }

  async withTransaction<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.useNodeSqlite) return fn();
    const db = this.ensureConnection();
    const depth = this.txDepth;
    const sp = `gdot_sp_${depth}`;
    this.txDepth = depth + 1;
    db.exec(depth === 0 ? "BEGIN IMMEDIATE" : `SAVEPOINT ${sp}`);
    try {
      const result = await fn();
      if (this.db === db) {
        db.exec(depth === 0 ? "COMMIT" : `RELEASE SAVEPOINT ${sp}`);
      }
      return result;
    } catch (err) {
      if (this.db === db) {
        try {
          db.exec(depth === 0 ? "ROLLBACK" : `ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp}`);
        } catch {
          // Preserve the original error if SQLite already rolled back the transaction.
        }
      }
      throw err;
    } finally {
      if (this.txDepth > depth) this.txDepth = depth;
    }
  }
}
