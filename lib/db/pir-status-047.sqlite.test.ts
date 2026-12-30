import { describe, expect, it } from "vitest";
import { MIGRATION_047_SQL } from "./migrations/047-pir-status";
import { defaultOwnPirStatus, MemoryPirStatusStore } from "./pir-status-store";

describe("migration 047 & pir-status-store", () => {
  it("defines all three SQLCipher tables with share-state constraints", () => {
    expect(MIGRATION_047_SQL).toContain("CREATE TABLE IF NOT EXISTS own_pir_status");
    expect(MIGRATION_047_SQL).toContain("CREATE TABLE IF NOT EXISTS peer_pir_status");
    expect(MIGRATION_047_SQL).toContain("CREATE TABLE IF NOT EXISTS pir_status_shares");
    expect(MIGRATION_047_SQL).toContain("'revoke_pending'");
  });

  it("round-trips own status key/slot, peer status records, and shares", async () => {
    const store = new MemoryPirStatusStore();
    const own = defaultOwnPirStatus(1000);
    expect(own.statusKey).toBeNull();
    expect(own.statusSlotIndex).toBeNull();

    const key = new Uint8Array(32).fill(0xab);
    await store.saveOwn({ ...own, statusKey: key, statusSlotIndex: 42, statusRev: 3, pendingRotation: true });
    const loaded = await store.getOwn();
    expect(loaded.statusKey).toEqual(key);
    expect(loaded.statusSlotIndex).toBe(42);
    expect(loaded.statusRev).toBe(3);
    expect(loaded.pendingRotation).toBe(true);

    const peerId = crypto.randomUUID();
    const peerKey = new Uint8Array(32).fill(0xcd);
    await store.upsertPeer({
      userId: peerId,
      statusKey: peerKey,
      statusSlotIndex: 77,
      statusRev: 1,
      senderDeviceId: crypto.randomUUID(),
      statusServerDomain: "peer.example",
      updatedAt: 1001,
    });
    expect((await store.getPeer(peerId))?.statusSlotIndex).toBe(77);
    expect(await store.listPeers()).toHaveLength(1);

    await store.upsertShare({ targetKind: "user", targetId: peerId, statusRev: 3, state: "sent", updatedAt: 1002 });
    expect(await store.listShares("user")).toHaveLength(1);

    await store.clearAll();
    expect(await store.listPeers()).toHaveLength(0);
    expect(await store.listShares()).toHaveLength(0);
  });
});
