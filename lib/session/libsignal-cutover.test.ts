import { describe, expect, it, vi } from "vitest";
import { InMemoryLibSignalSenderKeyStore } from "@/lib/db/libsignal-sender-key-store";
import { MemorySessionStore } from "@/lib/test/memory-stores";
import {
  InMemoryLibSignalCutoverPersistence,
  LIBSIGNAL_CUTOVER_VERSION,
  LibSignalCutoverService,
} from "./libsignal-cutover";

describe("LibSignalCutoverService (0.4.0 clean cutover)", () => {
  it("drops old v3 sessions & v2 sender keys once, uploads Kyber prekeys, and shows dismissible notice", async () => {
    const persistence = new InMemoryLibSignalCutoverPersistence();
    persistence.legacyPresent = true;
    const sessionStore = new MemorySessionStore();
    await sessionStore.save("peer.1", { peerDeviceId: "peer.1", serialized: new Uint8Array([1, 2, 3]) });
    const senderKeys = new InMemoryLibSignalSenderKeyStore();
    await senderKeys.setGroupDistributionId("g1", "old-dist");
    const clearCache = vi.fn();
    const replenish = vi.fn(async () => {});
    let now = 1_700_000_000_000;

    const svc = new LibSignalCutoverService({
      persistence,
      hasLocalIdentity: async () => true,
      sessionStore,
      libSignalSenderKeyStore: senderKeys,
      clearCryptoCache: clearCache,
      replenishPreKeys: replenish,
      clock: () => now,
    });

    const r1 = await svc.runIfNeeded();
    expect(r1).toEqual({ ran: true, hadLegacy: true });
    expect(await sessionStore.get("peer.1")).toBeNull();
    expect(persistence.clearedLegacySenderKeys).toBe(true);
    expect(await senderKeys.getGroupDistributionId("g1")).toBeNull();
    expect(clearCache).toHaveBeenCalledTimes(1);
    expect(replenish).toHaveBeenCalledTimes(1);
    expect(persistence.row?.cutoverVersion).toBe(LIBSIGNAL_CUTOVER_VERSION);
    expect(svc.getSnapshot()).toEqual({ completed: true, showNotice: true });

    // Second launch is a no-op and keeps notice visible until dismissed.
    const r2 = await svc.runIfNeeded();
    expect(r2).toEqual({ ran: false, hadLegacy: false });
    expect(replenish).toHaveBeenCalledTimes(1);
    expect(svc.getSnapshot().showNotice).toBe(true);

    // Dismiss persists.
    now += 5000;
    await svc.dismissNotice();
    expect(svc.getSnapshot().showNotice).toBe(false);
    expect(persistence.row?.noticeDismissedAt).toBe(now);
  });

  it("suppresses the upgrade notice on a fresh 0.4.0 install with no legacy sessions", async () => {
    const persistence = new InMemoryLibSignalCutoverPersistence();
    persistence.legacyPresent = false;
    const replenish = vi.fn(async () => {});
    const svc = new LibSignalCutoverService({
      persistence,
      hasLocalIdentity: async () => true,
      sessionStore: new MemorySessionStore(),
      replenishPreKeys: replenish,
    });
    const r = await svc.runIfNeeded();
    expect(r).toEqual({ ran: true, hadLegacy: false });
    expect(replenish).toHaveBeenCalledTimes(1);
    expect(svc.getSnapshot()).toEqual({ completed: true, showNotice: false });
  });
});
