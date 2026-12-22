/**
 * P2-13: RemovalCosignService persistence (SQLCipher / memory store), restart hydration,
 * expiry pruning, dismiss cleanup, and privacy-safe incoming notification hook.
 * Every test creates its own isolated accounts and devices.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";

import { ensureSignalInitialized } from "@/lib/crypto/init-signal";
import { changePolicyWithMik, startRemovalCosign, type RemovalCosignRequest } from "@/lib/identity/device-linking";
import { REMOVAL_REQUEST_TTL_MS, RemovalCosignService, type IncomingRemoval } from "@/lib/identity/removal-cosign-service";
import { MemoryRemovalCosignStore, type IRemovalCosignStore } from "@/lib/identity/removal-cosign-store";
import { DEFAULT_POLICY } from "@/lib/identity/types";
import { FakeIdentityServer } from "@/lib/test/fake-identity-server";
import { registered, secondActive } from "@/lib/test/link-fixtures";

beforeAll(async () => {
  await ensureSignalInitialized();
});

type Phone = Awaited<ReturnType<typeof registered>>;

async function setupThreeDevices(server: FakeIdentityServer) {
  const a = await registered(server);
  const a2 = await secondActive(server, a);
  const a3 = await secondActive(server, a);
  await changePolicyWithMik(
    { ...a.approver, submit: server.accountsApi },
    { ...DEFAULT_POLICY, removeByDevices: "cosign" },
    { entropy: a.id.recoveryEntropy.slice() },
  );
  return { a, a2, a3 };
}

function makeService(
  server: FakeIdentityServer,
  phone: Phone,
  opts: {
    store: IRemovalCosignStore;
    now: () => number;
    onIncomingRequest?: (entry: IncomingRemoval) => Promise<unknown> | void;
  },
) {
  return new RemovalCosignService({
    accountsApi: server.accountsApi,
    ownIdentityStore: phone.stores.ownIdentityStore,
    hardwareKeys: phone.hardwareKeys,
    deviceListStore: phone.stores.deviceListStore,
    store: opts.store,
    distribute: async () => undefined,
    now: opts.now,
    onIncomingRequest: opts.onIncomingRequest,
  });
}

describe("RemovalCosignService persistence & notifications (P2-13)", () => {
  it("persists incoming request across simulated app restart, hydrates, approves, and deletes from store", async () => {
    const server = new FakeIdentityServer();
    const { a, a2, a3 } = await setupThreeDevices(server);
    let clock = Date.now();
    const store = new MemoryRemovalCosignStore();
    const onIncoming = vi.fn();

    const { request } = await startRemovalCosign(a.approver, a3.id.own.deviceId);
    const svcBeforeRestart = makeService(server, a2, { store, now: () => clock, onIncomingRequest: onIncoming });
    await svcBeforeRestart.receive(request, a.id.own.deviceId);

    expect(svcBeforeRestart.incoming()).toHaveLength(1);
    expect(onIncoming).toHaveBeenCalledTimes(1);
    expect(await store.list()).toHaveLength(1);

    // Simulate app lock / kill / restart: brand-new service instance using the same persisted store.
    const svcAfterRestart = makeService(server, a2, { store, now: () => clock });
    expect(svcAfterRestart.incoming()).toHaveLength(0);
    const hydrated = await svcAfterRestart.hydrate();
    expect(hydrated).toBe(1);
    expect(svcAfterRestart.incoming()).toHaveLength(1);
    expect(svcAfterRestart.incoming()[0]!.requestId).toBe(request.requestId);

    // Approving after restart re-verifies against the chain, co-signs, submits, and deletes from store.
    await svcAfterRestart.approve(request.requestId);
    expect(svcAfterRestart.incoming()).toHaveLength(0);
    expect(await store.list()).toHaveLength(0);
    const latestDevices = server.chain(a.id.own.userId).at(-1)!.list.devices.map((d) => d.deviceId);
    expect(latestDevices).not.toContain(a3.id.own.deviceId);
  });

  it("prunes expired persisted requests on hydrate and never shows them", async () => {
    const server = new FakeIdentityServer();
    const { a, a2, a3 } = await setupThreeDevices(server);
    let clock = Date.now();
    const store = new MemoryRemovalCosignStore();

    const { request } = await startRemovalCosign(a.approver, a3.id.own.deviceId);
    const svc1 = makeService(server, a2, { store, now: () => clock });
    await svc1.receive(request, a.id.own.deviceId);
    expect(await store.list()).toHaveLength(1);

    // Advance past the 5-minute TTL and restart.
    clock += REMOVAL_REQUEST_TTL_MS + 1000;
    const svc2 = makeService(server, a2, { store, now: () => clock });
    const hydrated = await svc2.hydrate();
    expect(hydrated).toBe(0);
    expect(svc2.incoming()).toHaveLength(0);
    expect(await store.list()).toHaveLength(0);
  });

  it("dismiss removes the request from both memory and persisted store", async () => {
    const server = new FakeIdentityServer();
    const { a, a2, a3 } = await setupThreeDevices(server);
    const store = new MemoryRemovalCosignStore();
    const { request } = await startRemovalCosign(a.approver, a3.id.own.deviceId);
    const svc = makeService(server, a2, { store, now: () => Date.now() });

    await svc.receive(request, a.id.own.deviceId);
    expect(await store.list()).toHaveLength(1);

    svc.dismiss(request.requestId);
    // Allow best-effort async delete microtask to settle.
    await Promise.resolve();
    expect(svc.incoming()).toHaveLength(0);
    expect(await store.list()).toHaveLength(0);
  });

  it("fires onIncomingRequest once for valid requests and never for invalid or spoofed ones", async () => {
    const server = new FakeIdentityServer();
    const { a, a2, a3 } = await setupThreeDevices(server);
    const store = new MemoryRemovalCosignStore();
    const onIncoming = vi.fn();
    const svc = makeService(server, a2, { store, now: () => Date.now(), onIncomingRequest: onIncoming });

    const { request } = await startRemovalCosign(a.approver, a3.id.own.deviceId);

    // Spoofed senderDeviceId → dropped silently, no store write, no notification.
    await svc.receive(request, a3.id.own.deviceId);
    expect(onIncoming).not.toHaveBeenCalled();
    expect(await store.list()).toHaveLength(0);

    // Tampered signature → dropped silently, no store write, no notification.
    const badSig: RemovalCosignRequest = { ...request, firstSignatureBase64: Buffer.alloc(64, 7).toString('base64') };
    await svc.receive(badSig, a.id.own.deviceId);
    expect(onIncoming).not.toHaveBeenCalled();
    expect(await store.list()).toHaveLength(0);

    // Valid request → accepted, persisted, notified once.
    await svc.receive(request, a.id.own.deviceId);
    expect(onIncoming).toHaveBeenCalledTimes(1);
    expect(await store.list()).toHaveLength(1);

    // Duplicate delivery of the same requestId → does not spam onIncomingRequest.
    await svc.receive(request, a.id.own.deviceId);
    expect(onIncoming).toHaveBeenCalledTimes(1);
  });
});
