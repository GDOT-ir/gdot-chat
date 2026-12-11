/**
 * Real SQLite engine (system sqlite3 CLI, temp files): the open pragmas the app uses put the
 * database in WAL mode persistently, secure_delete stays ON with it, and a clean close
 * checkpoints the log into the main file. Also the side-file paths the wipe removes.
 * Fresh temp directory per test.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { journalModeOf, SQLCIPHER_JOURNAL_MODE, sqlcipherPostKeyPragmas } from "@/lib/db/sqlcipher-open-pragmas";
import { SQLITE_SIDECAR_SUFFIXES, sqliteSidecarUris } from "@/lib/db/sqlite-sidecar-paths";

const hasSqlite = (() => {
  try {
    execFileSync("sqlite3", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "gdot-wal-"));
  dirs.push(dir);
  return join(dir, "gdot-test.db");
}

/** Run SQL in one sqlite3 process (opens, runs, closes cleanly). */
function sql(file: string, script: string): string {
  return execFileSync("sqlite3", ["-bail", file], { input: script, encoding: "utf8" }).trim();
}

/** App pragmas minus the SQLCipher-only ones (plain sqlite3 has no cipher). */
function appPragmas(): string {
  return sqlcipherPostKeyPragmas(5000)
    .filter((p) => !p.includes("cipher_"))
    .map((p) => `${p};`)
    .join("\n");
}

describe.skipIf(!hasSqlite)("WAL on a real SQLite file", () => {
  it("the app's pragma list switches to WAL, keeps secure_delete ON, and WAL persists", () => {
    const file = tempDb();
    const out = sql(
      file,
      `${appPragmas()}\nCREATE TABLE m(id TEXT PRIMARY KEY, body TEXT);\nINSERT INTO m VALUES ('a','hello');\nPRAGMA secure_delete;\nPRAGMA journal_mode;`,
    );
    const lines = out.split("\n");
    expect(lines).toContain("wal");
    expect(lines).toContain("1"); // secure_delete
    // Persistent: a new connection without any pragma is still in WAL.
    expect(journalModeOf({ journal_mode: sql(file, "PRAGMA journal_mode;") })).toBe(SQLCIPHER_JOURNAL_MODE);
  });

  it("a clean close checkpoints everything into the main file (the -wal is removed or empty)", () => {
    const file = tempDb();
    sql(file, `${appPragmas()}\nCREATE TABLE m(id TEXT, body TEXT);\nINSERT INTO m VALUES ('x', 'secret-${crypto.randomUUID()}');`);
    // Stock SQLite (Android) deletes the log on close; Apple's build keeps a zero-length one.
    const wal = `${file}${SQLITE_SIDECAR_SUFFIXES[0]}`;
    expect(!existsSync(wal) || statSync(wal).size === 0).toBe(true);
    expect(sql(file, "SELECT count(*) FROM m;")).toBe("1");
  });

  it("secure_delete with WAL: deleted text is gone from the file after checkpoint", () => {
    const file = tempDb();
    const marker = `MARK${crypto.randomUUID().replace(/-/g, "")}`;
    sql(file, `${appPragmas()}\nCREATE TABLE m(id TEXT, body TEXT);\nINSERT INTO m VALUES ('x', '${marker}');`);
    sql(file, `PRAGMA secure_delete = ON;\nDELETE FROM m;\nPRAGMA wal_checkpoint(TRUNCATE);`);
    const bytes = execFileSync("cat", [file]);
    expect(bytes.includes(Buffer.from(marker))).toBe(false);
  });
});

describe("sqliteSidecarUris", () => {
  it("builds file:// URIs for -wal, -shm and -journal from a plain directory path", () => {
    expect(sqliteSidecarUris("/data/user/0/app/files/SQLite", "gdot.db")).toEqual([
      "file:///data/user/0/app/files/SQLite/gdot.db-wal",
      "file:///data/user/0/app/files/SQLite/gdot.db-shm",
      "file:///data/user/0/app/files/SQLite/gdot.db-journal",
    ]);
  });

  it("accepts a file:// directory with a trailing slash", () => {
    expect(sqliteSidecarUris("file:///x/SQLite/", "a.db")[0]).toBe("file:///x/SQLite/a.db-wal");
  });
});

describe("open pragma list", () => {
  it("keeps secure_delete ON and ends with journal_mode = WAL after busy_timeout", () => {
    const p = sqlcipherPostKeyPragmas(1234);
    expect(p).toContain("PRAGMA secure_delete = ON");
    expect(p[p.length - 1]).toBe("PRAGMA journal_mode = WAL");
    expect(p.indexOf("PRAGMA busy_timeout = 1234")).toBeLessThan(p.length - 1);
  });

  it("journalModeOf reads any driver's row shape", () => {
    expect(journalModeOf({ journal_mode: "WAL" })).toBe("wal");
    expect(journalModeOf({ "PRAGMA journal_mode": "delete" })).toBe("delete");
    expect(journalModeOf(null)).toBeNull();
    expect(journalModeOf({ journal_mode: 1 })).toBeNull();
  });
});
