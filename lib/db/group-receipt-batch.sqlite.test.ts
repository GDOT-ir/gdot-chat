import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import { loadGroupReceipts } from "@/lib/chat/group-receipts";
import {
  GroupReceiptStore,
  MemoryGroupReceiptStore,
  type GroupReceipt,
  type IGroupReceiptStore,
} from "@/lib/db/group-receipt-store";
import {
  SyncReceiptsHelper,
  type ReceiptsHelperHost,
} from "@/lib/session/sync/receipts";
import { SyncService } from "@/lib/session/sync-service";
import { SqliteCliDatabase } from "@/lib/test/sqlite-cli-database";

import { MIGRATION_012_SQL } from "./migrations/012-group-receipts";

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

const receiptTable = MIGRATION_012_SQL.slice(
  MIGRATION_012_SQL.indexOf("CREATE TABLE"),
  MIGRATION_012_SQL.indexOf("ALTER TABLE"),
);

async function rig(kind: "sqlite" | "memory") {
  if (kind === "memory") {
    const store = new MemoryGroupReceiptStore();
    return { store: store as IGroupReceiptStore, reads: null };
  }
  const db = new SqliteCliDatabase();
  open.push(db);
  await db.open();
  await db.run(receiptTable.slice(0, receiptTable.indexOf(";") + 1));
  const reads = vi.spyOn(db, "getAll");
  return { store: new GroupReceiptStore(db) as IGroupReceiptStore, reads };
}

function receipt(
  groupId: string,
  clientMessageId: string,
  over: Partial<GroupReceipt> = {},
): GroupReceipt {
  return {
    groupId,
    clientMessageId,
    fromUserId: randomUUID(),
    fromDeviceId: randomUUID(),
    kind: "delivered",
    at: Date.now(),
    ...over,
  };
}

const kinds = (["sqlite", "memory"] as const).filter(
  (k) => k === "memory" || hasSqlite,
);

describe.each(kinds)("batched group receipts (%s)", (kind) => {
  it("loads all requested messages with one query and matches single-message aggregates", async () => {
    const { store, reads } = await rig(kind);
    const group = randomUUID();
    const otherGroup = randomUUID();
    const ids = Array.from({ length: 3 + Math.floor(Math.random() * 5) }, () => randomUUID());
    const unrequested = randomUUID();
    const missing = randomUUID();
    const user = randomUUID();

    await store.upsert(receipt(group, ids[0]!, { fromUserId: user }));
    await store.upsert(receipt(group, ids[0]!, { fromUserId: user, kind: "read" }));
    await store.upsert(receipt(group, ids[0]!));
    await store.upsert(receipt(group, ids[1]!, { kind: "read" }));
    await store.upsert(receipt(otherGroup, ids[1]!));
    await store.upsert(receipt(group, unrequested));

    const helper = new SyncReceiptsHelper({
      groupReceiptStore: store,
    } as unknown as ReceiptsHelperHost);
    const service = Object.create(SyncService.prototype) as SyncService;
    Object.defineProperty(service, "receipts", { value: helper });

    reads?.mockClear();
    const requested = [...ids, ids[0]!, missing];
    const result = await loadGroupReceipts(service, group, requested);
    if (reads) expect(reads).toHaveBeenCalledTimes(1);

    expect([...result.keys()]).toEqual([...ids, missing]);
    expect(result.has(unrequested)).toBe(false);
    expect(result.get(missing)).toEqual({
      deliveredUserIds: [],
      readUserIds: [],
      deliveredDeviceCount: 0,
      readDeviceCount: 0,
    });
    for (const id of [...ids, missing]) {
      const single = await store.aggregate(group, id);
      const batched = result.get(id)!;
      expect([...batched.deliveredUserIds].sort()).toEqual([...single.deliveredUserIds].sort());
      expect([...batched.readUserIds].sort()).toEqual([...single.readUserIds].sort());
      expect(batched.deliveredDeviceCount).toBe(single.deliveredDeviceCount);
      expect(batched.readDeviceCount).toBe(single.readDeviceCount);
    }
    expect(result.get(ids[0]!)!.deliveredUserIds).toContain(user);
  });

  it("treats message ids as data and skips the query for an empty request", async () => {
    const { store, reads } = await rig(kind);
    const group = randomUUID();
    const unusual = ["__proto__", "quote'" + randomUUID(), ") OR 1=1 --"];
    for (const id of unusual) await store.upsert(receipt(group, id));
    await store.upsert(receipt(group, randomUUID()));

    reads?.mockClear();
    expect((await store.aggregateMany(group, [])).size).toBe(0);
    if (reads) expect(reads).not.toHaveBeenCalled();

    const result = await store.aggregateMany(group, unusual);
    if (reads) expect(reads).toHaveBeenCalledTimes(1);
    expect([...result.keys()]).toEqual(unusual);
    for (const id of unusual) {
      expect(result.get(id)!.deliveredDeviceCount).toBe(1);
    }
  });

  it("still uses one query for a history longer than SQLite's bind limit", async () => {
    const { store, reads } = await rig(kind);
    const group = randomUUID();
    const ids = Array.from({ length: 1000 }, () => randomUUID());
    await store.upsert(receipt(group, ids[999]!));
    await store.upsert(receipt(group, randomUUID()));
    await store.upsert(receipt(randomUUID(), ids[0]!));

    reads?.mockClear();
    const result = await store.aggregateMany(group, ids);
    if (reads) expect(reads).toHaveBeenCalledTimes(1);
    expect(result.size).toBe(ids.length);
    expect(result.get(ids[999]!)!.deliveredDeviceCount).toBe(1);
    expect(result.get(ids[0]!)!.deliveredDeviceCount).toBe(0);
  });
});
