import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";

import { LATEST_MIGRATION_VERSION, MigrationRunner } from "@/lib/db/migration-runner";
import {
  MemoryNotificationRouteStore,
  NOTIFICATION_ROUTE_TTL_MS,
  NOTIFICATION_TOKEN_REGEX,
  NotificationRouteStore,
  generateNotificationToken,
  type INotificationRouteStore,
} from "@/lib/db/notification-route-store";
import { SqliteCliDatabase } from "@/lib/test/sqlite-cli-database";

const CONV_ID = "11111111-2222-3333-4444-555555555555";
const GROUP_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

const hasSqlite = (() => {
  try {
    execFileSync("sqlite3", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const openDbs: SqliteCliDatabase[] = [];
afterEach(async () => {
  for (const db of openDbs.splice(0)) await db.deleteDatabase();
});

async function freshDb(upTo?: number): Promise<SqliteCliDatabase> {
  const db = new SqliteCliDatabase();
  openDbs.push(db);
  await db.open();
  await new MigrationRunner().runMigrations(db, upTo === undefined ? {} : { upTo });
  return db;
}

function runRouteStoreContract(
  label: string,
  makeStore: () => Promise<INotificationRouteStore>,
) {
  describe(label, () => {
    it("creates 128-bit base64url tokens and consumes them strictly once", async () => {
      const store = await makeStore();
      const dmToken = await store.create({ kind: "conversation", id: CONV_ID });
      expect(dmToken).toMatch(NOTIFICATION_TOKEN_REGEX);
      expect(dmToken.length).toBe(22);

      const groupToken = await store.create({ kind: "group", id: GROUP_ID });
      expect(groupToken).toMatch(NOTIFICATION_TOKEN_REGEX);
      expect(groupToken).not.toBe(dmToken);

      expect(await store.consume(dmToken)).toEqual({ kind: "conversation", id: CONV_ID });
      // Replay must fail (single-use).
      expect(await store.consume(dmToken)).toBeNull();

      expect(await store.consume(groupToken)).toEqual({ kind: "group", id: GROUP_ID });
      expect(await store.consume(groupToken)).toBeNull();
    });

    it("rejects expired tokens and deletes them on consume", async () => {
      const store = await makeStore();
      const t0 = 1_700_000_000_000;
      const token = await store.create({ kind: "devices" }, { now: t0 });

      // Just before 7-day TTL expires: valid.
      const stillValid = await store.create(
        { kind: "message-requests" },
        { now: t0 },
      );
      expect(await store.consume(stillValid, t0 + NOTIFICATION_ROUTE_TTL_MS - 1)).toEqual({
        kind: "message-requests",
      });

      // At/after TTL: rejected and deleted.
      expect(await store.consume(token, t0 + NOTIFICATION_ROUTE_TTL_MS)).toBeNull();
      expect(await store.consume(token, t0)).toBeNull();
    });

    it("purges only expired rows and clear() wipes everything", async () => {
      const store = await makeStore();
      const t0 = 1_700_000_000_000;
      const oldTok = await store.create({ kind: "link-approve" }, { now: t0 });
      const freshTok = await store.create(
        { kind: "chats" },
        { now: t0 + NOTIFICATION_ROUTE_TTL_MS - 1000 },
      );

      const removed = await store.purgeExpired(t0 + NOTIFICATION_ROUTE_TTL_MS);
      expect(removed).toBe(1);
      expect(await store.consume(oldTok, t0)).toBeNull();
      expect(await store.consume(freshTok, t0 + NOTIFICATION_ROUTE_TTL_MS)).toEqual({
        kind: "chats",
      });

      const signOutTok = await store.create({ kind: "conversation", id: CONV_ID }, { now: t0 });
      await store.clear();
      expect(await store.consume(signOutTok, t0)).toBeNull();
    });

    it("rejects invalid targets and malformed tokens", async () => {
      const store = await makeStore();
      await expect(
        store.create({ kind: "conversation", id: "not-a-uuid" }),
      ).rejects.toThrow();
      await expect(
        store.create({ kind: "group", id: "../devices" }),
      ).rejects.toThrow();
      await expect(
        store.create({ kind: "chats" }, { ttlMs: 0 }),
      ).rejects.toThrow();

      expect(await store.consume("")).toBeNull();
      expect(await store.consume("short")).toBeNull();
      expect(await store.consume("a/b+c=defghijklmno")).toBeNull();
    });
  });
}

runRouteStoreContract("MemoryNotificationRouteStore", async () => new MemoryNotificationRouteStore());

describe.skipIf(!hasSqlite)("NotificationRouteStore (SQLite migration 034)", () => {
  runRouteStoreContract("NotificationRouteStore (SQLite)", async () => {
    const db = await freshDb();
    return new NotificationRouteStore(db);
  });

  it("registers migration 034 and uses indexes for consume and purgeExpired", async () => {
    expect(LATEST_MIGRATION_VERSION).toBeGreaterThanOrEqual(34);
    const db = await freshDb();
    const store = new NotificationRouteStore(db);
    const token = await store.create({ kind: "conversation", id: CONV_ID }, { now: 1_000 });

    const selectPlan = await db.getAll<{ detail: string }>(
      "EXPLAIN QUERY PLAN SELECT route_json, expires_at FROM notification_route_tokens WHERE token = ?",
      [token],
    );
    expect(selectPlan.map((r) => r.detail).join(" ")).toMatch(/INDEX|PRIMARY KEY/i);

    const purgePlan = await db.getAll<{ detail: string }>(
      "EXPLAIN QUERY PLAN DELETE FROM notification_route_tokens WHERE expires_at <= ?",
      [2_000],
    );
    expect(purgePlan.map((r) => r.detail).join(" ")).toMatch(/idx_notification_route_tokens_expires_at/i);
  });

  it("refuses to mint tokens and returns null on consume when DB is locked/closed", async () => {
    const db = await freshDb();
    const store = new NotificationRouteStore(db);
    const token = await store.create({ kind: "group", id: GROUP_ID });
    await db.close();

    await expect(store.create({ kind: "conversation", id: CONV_ID })).rejects.toThrow(/locked|closed/i);
    expect(await store.consume(token)).toBeNull();
    expect(await store.purgeExpired()).toBe(0);
    await expect(store.clear()).resolves.toBeUndefined();
  });

  it("generates deterministic base64url token from injected 128-bit randomness", () => {
    const tok = generateNotificationToken((n) => new Uint8Array(n).fill(0xab));
    expect(tok).toMatch(NOTIFICATION_TOKEN_REGEX);
    expect(tok.length).toBe(22);
    expect(() => generateNotificationToken(() => new Uint8Array(8))).toThrow(/128 bits/i);
  });
});
