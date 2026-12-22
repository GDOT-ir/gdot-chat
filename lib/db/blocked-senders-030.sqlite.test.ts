import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";

import { afterEach, describe, expect, it } from "vitest";

import {
  formatMessageRequestPreview,
  groupMessageRequestsBySender,
} from "@/lib/chat/message-requests";
import {
  MemoryBlockedSenderStore,
  normalizeBlockedSenderKey,
  SqlBlockedSenderStore,
  type IBlockedSenderStore,
} from "@/lib/db/blocked-sender-store";
import type { QuarantinedEnvelope } from "@/lib/db/envelope-quarantine-store";
import { LATEST_MIGRATION_VERSION, MigrationRunner } from "@/lib/db/migration-runner";
import { SqliteCliDatabase } from "@/lib/test/sqlite-cli-database";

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

function runBlockedStoreSuite(
  name: string,
  makeStore: () => Promise<IBlockedSenderStore>,
) {
  describe(name, () => {
    it("blocks by userId across devices, lists newest-first, and unblocks cleanly", async () => {
      const store = await makeStore();
      const userA = `user-${randomUUID()}`;
      const devA1 = `dev-${randomUUID()}`;
      const devA2 = `dev-${randomUUID()}`;
      const devB = `dev-${randomUUID()}`;

      const recA = await store.block({
        senderUserId: userA.toUpperCase(),
        senderDeviceId: devA1,
        senderUsername: "alice_spam",
        blockedAtMs: 1_000,
      });
      expect(recA.senderKey).toBe(`user:${userA.toLowerCase()}`);

      const recB = await store.block({
        senderDeviceId: devB,
        senderUsername: "device_only_spam",
        blockedAtMs: 2_000,
      });
      expect(recB.senderKey).toBe(`device:${devB.toLowerCase()}`);

      // Matches same user on a different device, and matches original device.
      expect(await store.isBlocked({ senderUserId: userA, senderDeviceId: devA2 })).toBe(true);
      expect(await store.isBlocked({ senderDeviceId: devA1 })).toBe(true);
      expect(await store.isBlocked({ senderDeviceId: devB })).toBe(true);
      expect(await store.isBlocked({ senderUserId: `other-${randomUUID()}`, senderDeviceId: `dev-${randomUUID()}` })).toBe(false);

      const list = await store.list();
      expect(list.map((r) => r.senderKey)).toEqual([recB.senderKey, recA.senderKey]);

      await store.unblock(recA.senderKey);
      expect(await store.isBlocked({ senderUserId: userA, senderDeviceId: devA2 })).toBe(false);
      expect(await store.isBlocked({ senderDeviceId: devA1 })).toBe(false);
      expect((await store.list()).map((r) => r.senderKey)).toEqual([recB.senderKey]);
    });

    it("updates timestamp on re-block while preserving prior metadata", async () => {
      const store = await makeStore();
      const uid = `u-${randomUUID()}`;
      const dev = `d-${randomUUID()}`;

      await store.block({
        senderUserId: uid,
        senderDeviceId: dev,
        senderUsername: "stranger_one",
        blockedAtMs: 1_000,
      });
      const updated = await store.block({
        senderUserId: uid,
        blockedAtMs: 5_000,
      });

      expect(updated.blockedAtMs).toBe(5_000);
      expect(updated.senderUsername).toBe("stranger_one");
      expect(updated.senderDeviceId).toBe(dev);
    });
  });
}

describe("N4-13 / FEAT-07: blocked_senders migration 030 & message request grouping", () => {
  it("normalizes sender keys preferring userId over deviceId", () => {
    expect(normalizeBlockedSenderKey({ senderUserId: "  User-1 ", senderDeviceId: "Dev-1" })).toBe("user:user-1");
    expect(normalizeBlockedSenderKey({ senderDeviceId: "  Dev-2 " })).toBe("device:dev-2");
    expect(() => normalizeBlockedSenderKey({})).toThrow();
  });

  it("groups pending message requests by sender in chronological order", () => {
    const uidA = `u-${randomUUID()}`;
    const devA = `d-${randomUUID()}`;
    const devB = `d-${randomUUID()}`;
    const mk = (overrides: Partial<QuarantinedEnvelope>): QuarantinedEnvelope => ({
      id: `q-${randomUUID()}`,
      serverEnvelopeId: `env-${randomUUID()}`,
      senderDeviceId: devA,
      kind: "message_request",
      messageType: 3,
      ciphertext: new Uint8Array([1]),
      errorClass: "message_request",
      errorName: "unknown_sender",
      createdAt: 1_000,
      status: "pending",
      updatedAt: 1_000,
      ...overrides,
    });

    const q1 = mk({ senderUserId: uidA, createdAt: 1_000 });
    const q2 = mk({ senderUserId: uidA, senderUsername: "strangerA", createdAt: 3_000 });
    const q3 = mk({ senderDeviceId: devB, senderUsername: "strangerB", createdAt: 2_000 });

    const groups = groupMessageRequestsBySender([q2, q3, q1]);
    expect(groups).toHaveLength(2);
    expect(groups[0]!.displayName).toBe("strangerA");
    expect(groups[0]!.count).toBe(2);
    expect(groups[0]!.quarantineIds).toEqual([q1.id, q2.id]);
    expect(groups[0]!.latestAt).toBe(3_000);
    expect(formatMessageRequestPreview(groups[0]!.count)).toBe("Message request · 2 messages");

    expect(groups[1]!.displayName).toBe("strangerB");
    expect(groups[1]!.count).toBe(1);
    expect(formatMessageRequestPreview(groups[1]!.count)).toBe("Message request");
  });

  runBlockedStoreSuite("MemoryBlockedSenderStore", async () => new MemoryBlockedSenderStore());

  describe.skipIf(!hasSqlite)("SQLite migration 030 & SqlBlockedSenderStore", () => {
    it("upgrades cleanly from migration 29 to 30 and registers LATEST_MIGRATION_VERSION >= 30", async () => {
      expect(LATEST_MIGRATION_VERSION).toBeGreaterThanOrEqual(30);
      const db = await freshDb(29);
      await new MigrationRunner().runMigrations(db);
      const row = await db.getFirst<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'blocked_senders'`,
      );
      expect(row?.name).toBe("blocked_senders");
    });

    runBlockedStoreSuite("SqlBlockedSenderStore", async () => {
      const db = await freshDb();
      return new SqlBlockedSenderStore(db);
    });
  });
});
