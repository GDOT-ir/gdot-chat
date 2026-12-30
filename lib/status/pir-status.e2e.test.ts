import type { PirStatusMeta } from "./pir-status-types";
import { describe, expect, it, vi } from "vitest";
import { MemoryPirStatusStore } from "@/lib/db/pir-status-store";
import { createPirStatusKeyProvider } from "./pir-status-distribution";
import { PirStatusClient, type PirNativeCryptoAdapter, type PirTransportAdapter } from "./pir-status-client";
import { formatContactStatusLabel, formatGroupOnlineLabel } from "./pir-status-format";
import { getPirStatusRuntime, usePirStatusStore } from "@/stores/pir-status-store";

describe("PIR Online Status End-to-End Flow (Option C2+ real wiring)", () => {
  it("sweeps home Registered + federated Stateless contacts, populates ChatRoom & GroupRoom status, clears on lock, rotates key on unlock, wipes on duress", async () => {
    const store = usePirStatusStore.getState();
    store.handleUnlock();
    store.setVisibility("contacts");
    const { state } = getPirStatusRuntime();

    const realAliceKey = new Uint8Array(32).fill(0x19);
    const realBobKey = new Uint8Array(32).fill(0x2a);
    const pirStore = new MemoryPirStatusStore();
    await pirStore.saveOwn({
      statusKey: new Uint8Array(32).fill(0x22),
      statusSlotIndex: 3,
      statusRev: 1,
      authorDeviceId: "dev-1",
      statusServerDomain: null,
      pendingRotation: false,
      pendingSlotDelete: false,
      updatedAt: 1_767_100_000_000,
    });
    await pirStore.upsertPeer({ userId: "alice", statusKey: realAliceKey, statusSlotIndex: 11, statusRev: 1, senderDeviceId: "dev-a", statusServerDomain: null, updatedAt: 1_767_100_000_000 });
    await pirStore.upsertPeer({ userId: "bob", statusKey: realBobKey, statusSlotIndex: 22, statusRev: 1, senderDeviceId: "dev-b", statusServerDomain: "remote.example", updatedAt: 1_767_100_000_000 });
    const keys = createPirStatusKeyProvider(pirStore);

    let sessionSeq = 1;
    const crypto: PirNativeCryptoAdapter = {
      createSession: vi.fn(async () => ({ sessionHandle: sessionSeq++, yBodyBase64: "YBODY_54KB" })),
      buildRegisteredQuery: vi.fn((_h, _n, idx) => `REG:${idx}`),
      buildStatelessQuery: vi.fn((_h, _n, idx) => `SL:${idx}`),
      extractSlot: vi.fn((_h, r) => `SLOT:${r}`),
      decryptSlot: vi.fn((_k, idx) => ({ online: idx === 11, lastActiveBucketUnixS: 1_767_100_500 })),
      freeSession: vi.fn(),
    };
    const transport: PirTransportAdapter = {
      getMeta: vi.fn(async (): Promise<PirStatusMeta> => ({ mode: "pir", packing: "c2plus", numSlots: 1_000_000, entrySize: 32, ringDim: 2048, shardSizeBytes: 65536, numShards: 489, snapshotEpoch: 1, wSeedHex: "bb".repeat(32), mySlotIndex: 3 })),
      registerSessionKey: vi.fn(async () => {}),
      evictSessionKey: vi.fn(async () => {}),
      queryHomeRegistered: vi.fn(async (q) => ({ status: 200, responseBase64: `RESP:${q}` })),
      queryFederatedStateless: vi.fn(async (_d, q) => ({ status: 200, responseBase64: `FRESP:${q}` })),
    };

    const client = new PirStatusClient(state, crypto, transport, keys, 4, () => 1_767_101_400_000);
    const sweep = await client.sweepContacts([
      { contactId: "alice", slotIndex: 11 },
      { contactId: "bob", slotIndex: 22, serverDomain: "remote.example" },
    ]);
    expect(sweep.succeeded).toBe(2);
    usePirStatusStore.getState().recordStatus(state.getLiveStatus("alice")!);
    usePirStatusStore.getState().recordStatus(state.getLiveStatus("bob")!);

    const aliceBadge = formatContactStatusLabel(usePirStatusStore.getState().liveByContact.alice, 1_767_101_400_000);
    expect(aliceBadge?.online).toBe(true);
    const bobBadge = formatContactStatusLabel(usePirStatusStore.getState().liveByContact.bob, 1_767_101_400_000);
    expect(bobBadge?.online).toBe(false);
    const groupBadge = formatGroupOnlineLabel(["alice", "bob"], usePirStatusStore.getState().liveByContact);
    expect(groupBadge?.online).toBe(true);

    usePirStatusStore.getState().handleLock();
    await client.closeSession();
    expect(Object.keys(usePirStatusStore.getState().liveByContact)).toHaveLength(0);
    expect(crypto.freeSession).toHaveBeenCalledWith(1);

    usePirStatusStore.getState().handleUnlock();
    await client.ensureSession();
    expect(crypto.createSession).toHaveBeenCalledTimes(2);

    await usePirStatusStore.getState().handleDuressWipe();
    expect(usePirStatusStore.getState().visibility).toBe("nobody");
  });
});
