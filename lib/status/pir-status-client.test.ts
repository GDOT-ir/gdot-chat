import type { PirStatusMeta } from "./pir-status-types";
import { describe, expect, it, vi } from "vitest";
import { PirStatusControllerState } from "./pir-status-scheduler";
import { PirStatusClient, type PirNativeCryptoAdapter, type PirTransportAdapter } from "./pir-status-client";
import { PIR_STATUS_BACKOFF_BASE_MS, PIR_STATUS_POLL_INTERVAL_MS } from "./pir-status-types";

function makeState(): PirStatusControllerState {
  const s = new PirStatusControllerState();
  s.setFeatureEnabled(true);
  s.setVisibility("contacts");
  s.setScreenVisible(true);
  return s;
}

describe("PirStatusClient (Option C2+)", () => {
  it("reuses one session key across all contacts, bounds concurrency, and splits home Registered vs federated Stateless", async () => {
    const state = makeState();
    let active = 0; let maxActive = 0; let nextHandle = 1;
    const crypto: PirNativeCryptoAdapter = {
      createSession: vi.fn(async () => ({ sessionHandle: nextHandle++, yBodyBase64: "YB" })),
      buildRegisteredQuery: vi.fn((_h, _n, idx) => `REG:${idx}`),
      buildStatelessQuery: vi.fn((_h, _n, idx) => `SL:${idx}`),
      extractSlot: vi.fn((_h, r) => `SLOT:${r}`),
      decryptSlot: vi.fn(() => ({ online: true, lastActiveBucketUnixS: 1700000100 })),
      freeSession: vi.fn(),
    };
    const transport: PirTransportAdapter = {
      getMeta: vi.fn(async (): Promise<PirStatusMeta> => ({ mode: "pir", packing: "c2plus", numSlots: 10000, entrySize: 32, ringDim: 2048, shardSizeBytes: 65536, numShards: 5, snapshotEpoch: 1, wSeedHex: "aa".repeat(32), mySlotIndex: 1 })),
      registerSessionKey: vi.fn(async () => {}),
      evictSessionKey: vi.fn(async () => {}),
      queryHomeRegistered: vi.fn(async (q) => {
        active++; maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 5));
        active--;
        return { status: 200, responseBase64: `R:${q}` };
      }),
      queryFederatedStateless: vi.fn(async (dom, q) => ({ status: 200, responseBase64: `F:${dom}:${q}` })),
    };
    const keys = { getOwnProfileKey: async () => new Uint8Array(32), getContactProfileKey: async () => new Uint8Array(32) };
    const client = new PirStatusClient(state, crypto, transport, keys, 2);

    const contacts = [
      { contactId: "c1", slotIndex: 10 },
      { contactId: "c2", slotIndex: 20 },
      { contactId: "c3", slotIndex: 30 },
      { contactId: "c4", slotIndex: 40, serverDomain: "peer.example" },
    ];
    const res = await client.sweepContacts(contacts);
    expect(res).toEqual({ attempted: 4, succeeded: 4, failed: 0, skippedBecauseBackoff: false });
    expect(crypto.createSession).toHaveBeenCalledTimes(1);
    expect(transport.registerSessionKey).toHaveBeenCalledTimes(1);
    expect(transport.queryHomeRegistered).toHaveBeenCalledTimes(3);
    expect(transport.queryFederatedStateless).toHaveBeenCalledTimes(1);
    expect(maxActive).toBeLessThanOrEqual(2);
    expect(state.getLiveStatus("c4")?.online).toBe(true);

    // Closing session rotates key on next ensureSession (ephemeral per session)
    await client.closeSession();
    expect(crypto.freeSession).toHaveBeenCalledWith(1);
    expect(transport.evictSessionKey).toHaveBeenCalledTimes(1);
    await client.ensureSession();
    expect(crypto.createSession).toHaveBeenCalledTimes(2);
  });

  it("auto re-registers on 404 session_key_required and backs off on failures", async () => {
    expect(PIR_STATUS_POLL_INTERVAL_MS).toBe(60_000);
    let now = 1_000_000;
    const state = makeState();
    const crypto: PirNativeCryptoAdapter = {
      createSession: vi.fn(async () => ({ sessionHandle: 7, yBodyBase64: "YB" })),
      buildRegisteredQuery: vi.fn(() => "Q"),
      buildStatelessQuery: vi.fn(() => "Q"),
      extractSlot: vi.fn(() => "S"),
      decryptSlot: vi.fn(() => ({ online: false, lastActiveBucketUnixS: 1700000100 })),
      freeSession: vi.fn(),
    };
    let first = true;
    const transport: PirTransportAdapter = {
      getMeta: vi.fn(async (): Promise<PirStatusMeta> => ({ mode: "pir", packing: "c2plus", numSlots: 10000, entrySize: 32, ringDim: 2048, shardSizeBytes: 65536, numShards: 5, snapshotEpoch: 1, wSeedHex: "aa".repeat(32), mySlotIndex: 1 })),
      registerSessionKey: vi.fn(async () => {}),
      evictSessionKey: vi.fn(async () => {}),
      queryHomeRegistered: vi.fn(async () => {
        if (first) { first = false; return { status: 404 }; }
        return { status: 200, responseBase64: "OK" };
      }),
      queryFederatedStateless: vi.fn(async () => ({ status: 503 })),
    };
    const keys = { getOwnProfileKey: async () => new Uint8Array(32), getContactProfileKey: async () => new Uint8Array(32) };
    const client = new PirStatusClient(state, crypto, transport, keys, 2, () => now);

    const r1 = await client.sweepContacts([{ contactId: "c1", slotIndex: 5 }]);
    expect(r1.succeeded).toBe(1);
    expect(transport.registerSessionKey).toHaveBeenCalledTimes(2); // initial + 404 re-register

    // Failing sweep triggers backoff
    const r2 = await client.sweepContacts([{ contactId: "f1", slotIndex: 5, serverDomain: "down.example" }]);
    expect(r2.failed).toBe(1);
    expect(client.getConsecutiveFailures()).toBe(1);
    expect(client.getBackoffUntilMs()).toBe(now + PIR_STATUS_BACKOFF_BASE_MS);

    // Immediate retry is skipped due to backoff
    const r3 = await client.sweepContacts([{ contactId: "f1", slotIndex: 5, serverDomain: "down.example" }]);
    expect(r3.skippedBecauseBackoff).toBe(true);
  });
});
