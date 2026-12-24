import { execFileSync } from "node:child_process";

import { afterEach, describe, expect, it } from "vitest";

import {
  SqliteCliDatabase,
  inlineParams,
  parseQuoteRows,
} from "@/lib/test/sqlite-cli-database";

const hasSqliteCli = (() => {
  try {
    execFileSync("sqlite3", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const dbs: SqliteCliDatabase[] = [];
function makeDb(engine: "auto" | "cli" = "auto"): SqliteCliDatabase {
  const db = new SqliteCliDatabase({ engine });
  dbs.push(db);
  return db;
}

afterEach(async () => {
  for (const db of dbs.splice(0)) await db.deleteDatabase();
});

describe("SqliteCliDatabase", () => {
  it("inlines params and parses .mode quote rows", () => {
    expect(inlineParams("SELECT ?, ?, ?, ?, ?", ["it's", 42, true, null, new Uint8Array([0x0a, 0xff])])).toBe(
      "SELECT 'it''s', 42, 1, NULL, X'0aff'",
    );
    expect(() => inlineParams("SELECT ?", [1, 2])).toThrow(/2 params for 1 placeholders/);
    expect(() => inlineParams("SELECT ?, ?", [1])).toThrow(/missing SQL parameter #2/);
    expect(() => inlineParams("SELECT ?", [Number.NaN])).toThrow(/non-finite SQL number/);
    expect(inlineParams("SELECT 'a?b', ?", ["ok"])).toBe("SELECT 'a?b', 'ok'");

    const parsed = parseQuoteRows("1,'a''b',NULL,X'0102',3.5\n2,'c',0,X'',-7");
    expect(parsed).toEqual([
      [1, "a'b", null, new Uint8Array([1, 2]), 3.5],
      [2, "c", 0, new Uint8Array([]), -7],
    ]);
  });

  const engines: ("auto" | "cli")[] = hasSqliteCli ? ["auto", "cli"] : ["auto"];

  describe.each(engines)("engine=%s", (engine) => {
    it("round-trips types, returns plain row objects, and reports changes/lastInsertRowId", async () => {
      const db = makeDb(engine);
      await db.run(
        "CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, flag INTEGER, raw BLOB, note TEXT)",
      );
      const blob = new Uint8Array([0, 1, 127, 255]);
      const r1 = await db.run(
        "INSERT INTO items (name, flag, raw, note) VALUES (?, ?, ?, ?)",
        ["O'Brien — سلام", true, blob, null],
      );
      expect(r1).toEqual({ changes: 1, lastInsertRowId: 1 });

      const row = await db.getFirst<{
        id: number;
        name: string;
        flag: number;
        raw: Uint8Array;
        note: string | null;
      }>("SELECT id, name, flag, raw, note FROM items WHERE id = ?", [r1.lastInsertRowId]);
      expect(row).not.toBeNull();
      expect(Object.getPrototypeOf(row)).toBe(Object.prototype);
      expect(row?.name).toBe("O'Brien — سلام");
      expect(row?.flag).toBe(1);
      expect(Array.from(row?.raw ?? [])).toEqual([0, 1, 127, 255]);
      expect(row?.note).toBeNull();

      const upd = await db.run("UPDATE items SET flag = ? WHERE id = ?", [false, r1.lastInsertRowId]);
      expect(upd.changes).toBe(1);
      expect(await db.getAll("SELECT id FROM items WHERE id = ?", [999])).toEqual([]);
      expect(await db.getFirst("SELECT id FROM items WHERE id = ?", [999])).toBeNull();
    });

    it("executes multi-statement SQL without parameters and supports comments", async () => {
      const db = makeDb(engine);
      await db.run(`
        -- initial schema
        CREATE TABLE a (id INTEGER PRIMARY KEY, val TEXT);
        CREATE TABLE b (id INTEGER PRIMARY KEY, a_id INTEGER);
        INSERT INTO a (id, val) VALUES (1, 'one');
        INSERT INTO b (id, a_id) VALUES (10, 1);
      `);
      const rows = await db.getAll<{ val: string; bid: number }>(
        "SELECT a.val, b.id AS bid FROM a JOIN b ON b.a_id = a.id",
      );
      expect(rows).toEqual([{ val: "one", bid: 10 }]);
    });

    it("supports FTS5 trigram search including Persian/Unicode", async () => {
      const db = makeDb(engine);
      await db.run("CREATE VIRTUAL TABLE docs USING fts5(body, tokenize='trigram')");
      await db.run("INSERT INTO docs (body) VALUES (?)", ["hello world سلام دنیا"]);
      await db.run("INSERT INTO docs (body) VALUES (?)", ["unrelated entry"]);
      const hits = await db.getAll<{ body: string }>(
        "SELECT body FROM docs WHERE docs MATCH ?",
        ['"سلام"'],
      );
      expect(hits).toEqual([{ body: "hello world سلام دنیا" }]);
    });

    it("persists data across close() and reopen() and cleans up on deleteDatabase()", async () => {
      const db = makeDb(engine);
      await db.open();
      expect(db.isOpen()).toBe(true);
      await db.run("CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT)");
      await db.run("INSERT INTO kv (k, v) VALUES (?, ?)", ["persisted", "yes"]);
      await db.close();
      expect(db.isOpen()).toBe(false);

      await db.open();
      expect(db.isOpen()).toBe(true);
      expect(await db.getFirst<{ v: string }>("SELECT v FROM kv WHERE k = ?", ["persisted"])).toEqual({
        v: "yes",
      });

      await db.deleteDatabase();
      expect(db.isOpen()).toBe(false);
    });

    it("rejects non-finite numeric parameters", async () => {
      const db = makeDb(engine);
      await db.run("CREATE TABLE n (v REAL)");
      await expect(db.run("INSERT INTO n (v) VALUES (?)", [Number.POSITIVE_INFINITY])).rejects.toThrow(
        /non-finite SQL number/,
      );
    });
  });

  it("commits and rolls back real transactions and nested savepoints on the default engine", async () => {
    const db = makeDb("auto");
    await db.run("CREATE TABLE log (entry TEXT PRIMARY KEY)");

    await db.withTransaction(async () => {
      await db.run("INSERT INTO log (entry) VALUES (?)", ["outer-keep"]);
      await expect(
        db.withTransaction(async () => {
          await db.run("INSERT INTO log (entry) VALUES (?)", ["inner-drop"]);
          throw new Error("inner abort");
        }),
      ).rejects.toThrow("inner abort");
      await db.run("INSERT INTO log (entry) VALUES (?)", ["outer-after"]);
    });

    await expect(
      db.withTransaction(async () => {
        await db.run("INSERT INTO log (entry) VALUES (?)", ["outer-drop"]);
        throw new Error("outer abort");
      }),
    ).rejects.toThrow("outer abort");

    const rows = await db.getAll<{ entry: string }>("SELECT entry FROM log ORDER BY entry");
    expect(rows.map((r) => r.entry)).toEqual(["outer-after", "outer-keep"]);
  });

  it("enforces foreign keys across statements on the default engine", async () => {
    const db = makeDb("auto");
    await db.run("PRAGMA foreign_keys = ON;");
    await db.run("CREATE TABLE parents (id INTEGER PRIMARY KEY)");
    await db.run("CREATE TABLE children (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parents(id))");
    await expect(db.run("INSERT INTO children (id, parent_id) VALUES (1, 999)")).rejects.toThrow(
      /FOREIGN KEY/i,
    );
    await db.run("INSERT INTO parents (id) VALUES (999)");
    await expect(db.run("INSERT INTO children (id, parent_id) VALUES (1, 999)")).resolves.toMatchObject({
      changes: 1,
    });
  });
});
