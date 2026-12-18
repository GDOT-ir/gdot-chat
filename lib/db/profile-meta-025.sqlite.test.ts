import { execFileSync } from "node:child_process";

import { afterEach, describe, expect, it } from "vitest";

import { MigrationRunner } from "@/lib/db/migration-runner";
import { ProfileMetaStore } from "@/lib/db/profile-meta-store";
import { SqliteCliDatabase } from "@/lib/test/sqlite-cli-database";

const hasSqlite = (() => {
  try {
    execFileSync("sqlite3", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const open: SqliteCliDatabase[] = [];
afterEach(async () => {
  for (const db of open.splice(0)) await db.deleteDatabase();
});

describe.skipIf(!hasSqlite)("migration 025 — profile_meta binding (real SQLite)", () => {
  it("runs full migrations 001..025, binds profileId and serverId once, and refuses mismatches", async () => {
    const db = new SqliteCliDatabase();
    open.push(db);
    await new MigrationRunner().runMigrations(db);

    const store = new ProfileMetaStore(db);
    expect(await store.get()).toBeNull();
    expect(await store.checkAndBind("default", null, 1000)).toEqual({ ok: true, boundNow: true });
    expect(await store.checkAndBind("default", "11111111-2222-4333-8444-555555555555", 2000)).toEqual({
      ok: true,
      boundNow: true,
    });
    expect(await store.checkAndBind("default", "11111111-2222-4333-8444-555555555555", 3000)).toEqual({
      ok: true,
      boundNow: false,
    });
    expect(await store.checkAndBind("default", "99999999-9999-4999-8999-999999999999", 4000)).toEqual({
      ok: false,
      code: "SERVER_CHANGED",
      expected: "11111111-2222-4333-8444-555555555555",
      got: "99999999-9999-4999-8999-999999999999",
    });
    expect(await store.checkAndBind("p_other", "11111111-2222-4333-8444-555555555555", 4000)).toEqual({
      ok: false,
      code: "PROFILE_MISMATCH",
      expected: "default",
      got: "p_other",
    });
  });
});
