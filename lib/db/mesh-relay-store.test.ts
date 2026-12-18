import { execFileSync } from "node:child_process";

import { afterEach, describe, expect, it } from "vitest";

import {
  MemoryMeshRelayStore,
  MeshRelayStore,
  parseAckedBitmap,
  serializeAckedBitmap,
  type IMeshRelayStore,
  type MeshRelayQueueItem,
} from "@/lib/db/mesh-relay-store";
import { MessageStore } from "@/lib/db/message-store";
import { LATEST_MIGRATION_VERSION, MigrationRunner } from "@/lib/db/migration-runner";
import { DEFAULT_MESH_SETTINGS } from "@/lib/mesh/mesh-types";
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
  for (const db of openDbs.splice(0)) {
    await db.deleteDatabase();
  }
});

function makeQueueItem(
  id: string,
  overrides: Partial<MeshRelayQueueItem> = {},
): MeshRelayQueueItem {
  const blob = new Uint8Array(overrides.byteSize ?? 100).fill(0xab);
  return {
    envelopeId: id,
    isOwn: false,
    isMedia: false,
    byteSize: blob.byteLength,
    hopCount: 1,
    maxHops: 4,
    createdAt: 1_000,
    expiresAt: 100_000,
    envelopeBlob: blob,
    status: "queued",
    ...overrides,
  };
}

function runSharedStoreContract(name: string, factory: () => Promise<IMeshRelayStore>) {
  describe(name, () => {
    it("deduplicates seen envelopes and purges expired rows", async () => {
      const store = await factory();
      expect(await store.hasSeen("env-1")).toBe(false);
      await store.markSeen("env-1", 1000, 5000);
      await store.markSeen("env-2", 1000, 20000);
      expect(await store.hasSeen("env-1")).toBe(true);

      await store.enqueue(makeQueueItem("q-exp", { expiresAt: 5000 }), {
        relayTextMaxBytes: 10_000,
        relayMediaMaxBytes: 10_000,
      });
      await store.enqueue(makeQueueItem("q-live", { expiresAt: 20000 }), {
        relayTextMaxBytes: 10_000,
        relayMediaMaxBytes: 10_000,
      });

      const purged = await store.purgeExpired(10_000);
      expect(purged.removedQueue).toBe(1);
      expect(purged.removedSeen).toBe(1);
      expect(await store.hasSeen("env-1")).toBe(false);
      expect(await store.hasSeen("env-2")).toBe(true);
      expect(await store.getQueued("q-exp")).toBeNull();
      expect(await store.getQueued("q-live")).not.toBeNull();
    });

    it("enforces FIFO relay eviction and NEVER evicts is_own = 1 items", async () => {
      const store = await factory();
      const caps = { relayTextMaxBytes: 250, relayMediaMaxBytes: 250 };

      // Own message larger than the relay cap is still accepted and never evicted
      const ownRes = await store.enqueue(
        makeQueueItem("own-1", { isOwn: true, byteSize: 400, createdAt: 100 }),
        caps,
      );
      expect(ownRes.accepted).toBe(true);

      // Two relayed items fit (100 + 100 <= 250)
      expect(
        (await store.enqueue(makeQueueItem("r-1", { byteSize: 100, createdAt: 200 }), caps))
          .accepted,
      ).toBe(true);
      expect(
        (await store.enqueue(makeQueueItem("r-2", { byteSize: 100, createdAt: 300 }), caps))
          .accepted,
      ).toBe(true);

      // Third relayed item (100) evicts oldest relayed (r-1), keeping own-1 and r-2
      const res3 = await store.enqueue(
        makeQueueItem("r-3", { byteSize: 100, createdAt: 400 }),
        caps,
      );
      expect(res3.accepted).toBe(true);
      expect(res3.evictedIds).toEqual(["r-1"]);

      expect(await store.getQueued("own-1")).not.toBeNull();
      expect(await store.getQueued("r-1")).toBeNull();
      expect(await store.getQueued("r-2")).not.toBeNull();
      expect(await store.getQueued("r-3")).not.toBeNull();

      // Single relayed item larger than cap is rejected
      const tooBig = await store.enqueue(
        makeQueueItem("r-huge", { byteSize: 300, createdAt: 500 }),
        caps,
      );
      expect(tooBig.accepted).toBe(false);
    });

    it("supports relayMediaMaxBytes = 0 (unlimited) and disappearing-message purge", async () => {
      const store = await factory();
      const unlimitedCaps = { relayTextMaxBytes: 1000, relayMediaMaxBytes: 0 };

      for (let i = 0; i < 4; i++) {
        const res = await store.enqueue(
          makeQueueItem(`m-${i}`, { isMedia: true, byteSize: 5_000, createdAt: i * 10 }),
          unlimitedCaps,
        );
        expect(res.accepted).toBe(true);
        expect(res.evictedIds).toEqual([]);
      }

      const removed = await store.purgeEnvelopes(["m-1", "m-2"]);
      expect(removed).toBe(2);
      const stats = await store.getStats(1000);
      expect(stats.relayedMediaCount).toBe(2);
      expect(stats.relayedMediaBytes).toBe(10_000);
    });

    it("persists resumable media transfer records and MeshSettings defaults", async () => {
      const store = await factory();

      const defaults = await store.getSettings();
      expect(defaults).toEqual(DEFAULT_MESH_SETTINGS);
      expect(defaults.enabled).toBe(false);
      expect(defaults.mode).toBe("auto_fallback");

      await store.saveSettings({
        ...defaults,
        enabled: true,
        mode: "always_on",
        enableBle: false,
        relayMediaMaxBytes: 0,
      });
      const reloaded = await store.getSettings();
      expect(reloaded.enabled).toBe(true);
      expect(reloaded.mode).toBe("always_on");
      expect(reloaded.enableBle).toBe(false);
      expect(reloaded.relayMediaMaxBytes).toBe(0);

      await store.upsertMediaTransfer({
        transferId: "tx-1",
        direction: "outgoing",
        peerId: "peer-b",
        filePath: "/media/video.genc",
        fileSha256: "abc123",
        totalBytes: 1_000_000,
        chunkSize: 65_536,
        totalChunks: 16,
        ackedBitmap: serializeAckedBitmap([0, 1, 2, 5]),
        activeTransport: "classic_bt",
        state: "transferring",
        updatedAt: 5000,
      });

      const rec = await store.getMediaTransfer("tx-1");
      expect(rec).not.toBeNull();
      expect(rec!.ackedBitmap).toBe("0-2,5");
      expect(Array.from(parseAckedBitmap(rec!.ackedBitmap))).toEqual([0, 1, 2, 5]);
      expect(rec!.activeTransport).toBe("classic_bt");
    });
  });
}

runSharedStoreContract("MemoryMeshRelayStore", async () => new MemoryMeshRelayStore());

describe.skipIf(!hasSqlite)("migration 027 — MeshRelayStore & messages.delivery_transport (real SQLite)", () => {
  runSharedStoreContract("SQLite MeshRelayStore (migration 027)", async () => {
    const db = new SqliteCliDatabase();
    openDbs.push(db);
    await new MigrationRunner().runMigrations(db);
    return new MeshRelayStore(db);
  });

  it("registers migration 027 and round-trips messages.delivery_transport ('server' default & 'mesh')", async () => {
    expect(LATEST_MIGRATION_VERSION).toBeGreaterThanOrEqual(27);
    const db = new SqliteCliDatabase();
    openDbs.push(db);
    await new MigrationRunner().runMigrations(db);

    await db.run(
      `INSERT INTO conversations (id, peer_user_id, peer_username, peer_device_id, last_message_preview, last_message_at, unread_count)
       VALUES ('conv-1', 'u-peer', 'alice', 'dev-1', '', 0, 0)`,
    );

    const msgStore = new MessageStore(db);
    await msgStore.insert({
      id: "m-server",
      clientId: "c-server",
      conversationId: "conv-1",
      direction: "incoming",
      kind: "text",
      plaintext: "via server",
      status: "delivered",
      senderDeviceId: "dev-1",
      createdAt: 1000,
    });
    await msgStore.insert({
      id: "m-mesh",
      clientId: "c-mesh",
      conversationId: "conv-1",
      direction: "incoming",
      kind: "text",
      plaintext: "via mesh",
      status: "delivered",
      senderDeviceId: "dev-1",
      createdAt: 2000,
      deliveryTransport: "mesh",
    });

    const list = await msgStore.listByConversation("conv-1", 10);
    expect(list.map((m) => [m.id, m.deliveryTransport])).toEqual([
      ["m-server", "server"],
      ["m-mesh", "mesh"],
    ]);
  });
});

