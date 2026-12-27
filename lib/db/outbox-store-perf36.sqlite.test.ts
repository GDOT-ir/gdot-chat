import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IDatabase, SqlParams } from "@/lib/db/database-types";
import { MigrationRunner } from "@/lib/db/migration-runner";
import { OutboxStore } from "@/lib/db/outbox-store";
import { SqliteCliDatabase } from "@/lib/test/sqlite-cli-database";

const hasSqlite = (() => { try { execFileSync("sqlite3", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } })();

function spyDb(inner: IDatabase) {
  const sqlLog: string[] = [];
  const wrapped: IDatabase = {
    open: (p) => inner.open(p),
    close: () => inner.close(),
    isOpen: () => inner.isOpen(),
    deleteDatabase: () => inner.deleteDatabase(),
    run: async (sql, params?: SqlParams) => {
      sqlLog.push(sql);
      return inner.run(sql, params);
    },
    getFirst: async <T,>(sql: string, params?: SqlParams) => {
      sqlLog.push(sql);
      return inner.getFirst<T>(sql, params);
    },
    getAll: async <T,>(sql: string, params?: SqlParams) => {
      sqlLog.push(sql);
      return inner.getAll<T>(sql, params);
    },
    withTransaction: (fn) => inner.withTransaction(fn),
  };
  return { db: wrapped, sqlLog };
}

describe.skipIf(!hasSqlite)("PERF-36 OutboxStore explicit columns & lightweight metadata scans (real SQLite)", () => {
  const openDbs: SqliteCliDatabase[] = [];
  afterEach(async () => {
    while (openDbs.length > 0) {
      await openDbs.pop()!.close();
    }
  });

  it("runs all outbox queries with zero SELECT *, omits plaintext in metadata scans, and trims without loading plaintext", async () => {
    const raw = new SqliteCliDatabase();
    await raw.open();
    openDbs.push(raw);
    await new MigrationRunner().runMigrations(raw);
    const { db, sqlLog } = spyDb(raw);
    const store = new OutboxStore(db);

    const now = 10_000;
    const convId = randomUUID();
    const peerId = randomUUID();
    const devId = randomUUID();
    const groupId = randomUUID();
    const id1 = randomUUID();
    const id2 = randomUUID();
    const idGrp = randomUUID();

    await store.upsertPending({
      clientMessageId: id1,
      localMessageId: randomUUID(),
      conversationId: convId,
      peerUserId: peerId,
      peerDeviceId: devId,
      plaintext: "SUPER_SECRET_BODY_1",
      createdAt: 100,
      expiresAt: now + 5000,
    });
    await store.upsertPending({
      clientMessageId: id2,
      localMessageId: randomUUID(),
      conversationId: convId,
      peerUserId: peerId,
      peerDeviceId: devId,
      plaintext: "SUPER_SECRET_BODY_2",
      createdAt: 200,
      expiresAt: now + 5000,
    });
    await store.upsertPending({
      clientMessageId: idGrp,
      localMessageId: randomUUID(),
      conversationId: groupId,
      peerUserId: "group",
      peerDeviceId: "group",
      groupId,
      plaintext: "SUPER_SECRET_GROUP_BODY",
      createdAt: 300,
      expiresAt: now + 5000,
    });

    sqlLog.length = 0;

    // Lightweight metadata scans must NOT select plaintext.
    const metaPeer = await store.listPendingMetadataForPeerDevice(devId, now);
    expect(metaPeer.map((r) => r.clientMessageId)).toEqual([id1, id2]);
    expect("plaintext" in metaPeer[0]!).toBe(false);

    const metaConv = await store.listPendingMetadataForConversation(convId, now);
    expect(metaConv.map((r) => r.clientMessageId)).toEqual([id1, id2]);
    expect("plaintext" in metaConv[0]!).toBe(false);

    const metaGrp = await store.listPendingGroupMetadata(now);
    expect(metaGrp.map((r) => r.clientMessageId)).toEqual([idGrp]);
    expect("plaintext" in metaGrp[0]!).toBe(false);

    for (const q of sqlLog) {
      expect(q).not.toMatch(/SELECT\s+\*/i);
      expect(q).not.toMatch(/\bplaintext\b/i);
    }

    // Full queries still return plaintext with explicit columns.
    sqlLog.length = 0;
    const fullPeer = await store.listPendingForPeerDevice(devId, now);
    expect(fullPeer.map((r) => r.plaintext)).toEqual(["SUPER_SECRET_BODY_1", "SUPER_SECRET_BODY_2"]);
    expect((await store.listPendingForConversation(convId, now)).length).toBe(2);
    expect((await store.listPendingGroups(now))[0]?.plaintext).toBe("SUPER_SECRET_GROUP_BODY");
    expect((await store.get(id1))?.plaintext).toBe("SUPER_SECRET_BODY_1");
    for (const q of sqlLog) expect(q).not.toMatch(/SELECT\s+\*/i);

    // trimConversation selects only client_message_id (no plaintext).
    sqlLog.length = 0;
    expect(await store.trimConversation(convId, 1)).toBe(1);
    expect(sqlLog[0]).toMatch(/SELECT\s+client_message_id\s+FROM\s+message_outbox/i);
    expect(sqlLog[0]).not.toMatch(/\bplaintext\b/i);
    expect(await store.get(id1)).toBeNull();
    expect((await store.get(id2))?.plaintext).toBe("SUPER_SECRET_BODY_2");

    // Spy check: caller scanning metadata avoids calling get() until actually sending.
    const getSpy = vi.spyOn(store, "get");
    const metas = await store.listPendingMetadataForPeerDevice(devId, now);
    expect(metas).toHaveLength(1);
    expect(getSpy).not.toHaveBeenCalled();
  });

  it("FEAT-55: preserves waiting_for_peer_key and waiting_for_group_key statuses across real SQLite reads", async () => {
    const raw = new SqliteCliDatabase();
    await raw.open();
    openDbs.push(raw);
    await new MigrationRunner().runMigrations(raw);
    const store = new OutboxStore(raw);
    const now = 50_000;
    const convPeer = randomUUID();
    const convGroup = randomUUID();
    const groupId = randomUUID();
    const peerMsgId = randomUUID();
    const groupMsgId = randomUUID();
    const pendingMsgId = randomUUID();

    await store.upsertPending({
      clientMessageId: peerMsgId,
      localMessageId: randomUUID(),
      conversationId: convPeer,
      peerUserId: randomUUID(),
      peerDeviceId: randomUUID(),
      plaintext: "held-for-peer-dk",
      status: "waiting_for_peer_key",
      createdAt: 100,
      expiresAt: now + 60_000,
    });
    await store.upsertPending({
      clientMessageId: groupMsgId,
      localMessageId: randomUUID(),
      conversationId: convGroup,
      peerUserId: groupId,
      peerDeviceId: "group",
      groupId,
      plaintext: "held-for-group-dk",
      status: "waiting_for_group_key",
      createdAt: 200,
      expiresAt: now + 60_000,
    });
    await store.upsertPending({
      clientMessageId: pendingMsgId,
      localMessageId: randomUUID(),
      conversationId: convPeer,
      peerUserId: randomUUID(),
      peerDeviceId: randomUUID(),
      plaintext: "normal-pending",
      status: "pending",
      createdAt: 300,
      expiresAt: now + 60_000,
    });

    expect((await store.get(peerMsgId))?.status).toBe("waiting_for_peer_key");
    expect((await store.get(groupMsgId))?.status).toBe("waiting_for_group_key");
    expect((await store.get(pendingMsgId))?.status).toBe("pending");

    const waitingPeer = await store.listWaitingForPeerKey(convPeer, now);
    expect(waitingPeer).toHaveLength(1);
    expect(waitingPeer[0]!.status).toBe("waiting_for_peer_key");

    const waitingGroup = await store.listWaitingForGroupKey(groupId, now);
    expect(waitingGroup).toHaveLength(1);
    expect(waitingGroup[0]!.status).toBe("waiting_for_group_key");

    const pendingMetas = await store.listPendingMetadataForConversation(convPeer, now);
    expect(pendingMetas.map((m) => [m.clientMessageId, m.status])).toEqual([[pendingMsgId, "pending"]]);
  });
});
