/**
 * Test-only IDatabase over the system `sqlite3` CLI and a temp file, so schema migrations and
 * store SQL run against a real SQLite engine in vitest (expo-sqlite / SQLCipher need a device).
 * Parameters are inlined as SQL literals; results come back in `.mode quote` and are parsed.
 * No SQLCipher (the passphrase is ignored) and no real transactions — tests only.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { IDatabase, RunResult, SqlParams } from "@/lib/db/database-types";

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

export class SqliteCliDatabase implements IDatabase {
  private readonly dir = mkdtempSync(join(tmpdir(), "gdot-sqlite-"));
  private readonly file = join(this.dir, "test.db");
  private opened = false;

  private exec(sql: string): string {
    return execFileSync("sqlite3", ["-bail", "-cmd", ".headers on", "-cmd", ".mode quote", this.file], {
      input: sql.trim().endsWith(";") ? sql : `${sql};`,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    });
  }

  async open(): Promise<void> {
    this.opened = true;
  }
  async close(): Promise<void> {
    this.opened = false;
  }
  isOpen(): boolean {
    return this.opened;
  }
  async deleteDatabase(): Promise<void> {
    this.opened = false;
    rmSync(this.dir, { recursive: true, force: true });
  }

  async run(sql: string, params?: SqlParams): Promise<RunResult> {
    const out = this.exec(`${inlineParams(sql, params)};\nSELECT changes() AS c, last_insert_rowid() AS r;`);
    const rows = parseQuoteRows(out.trim());
    const last = rows[rows.length - 1] ?? [0, 0];
    return { changes: Number(last[0] ?? 0), lastInsertRowId: Number(last[1] ?? 0) };
  }

  async getAll<T>(sql: string, params?: SqlParams): Promise<T[]> {
    const out = this.exec(inlineParams(sql, params));
    if (!out.trim()) return [];
    const [header, ...rows] = parseQuoteRows(out.replace(/\n$/, ""));
    const cols = (header ?? []).map(String);
    return rows.map((r) => Object.fromEntries(cols.map((c, k) => [c, r[k] ?? null])) as T);
  }

  async getFirst<T>(sql: string, params?: SqlParams): Promise<T | null> {
    return (await this.getAll<T>(sql, params))[0] ?? null;
  }

  async withTransaction<T>(fn: () => Promise<T>): Promise<T> {
    return fn();
  }
}
