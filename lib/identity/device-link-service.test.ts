/**
 * DeviceLinkService (step 8 client state): device list view with names, pending countdown timer,
 * pending → active transition (group catch-up once, USK request throttled), co-sign requests,
 * reset. Fresh accounts per test; time is injected (no real waiting).
 */
import { beforeAll, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/api/api-client";
import { ensureSignalInitialized } from "@/lib/crypto/init-signal";
import { DeviceLinkService, isOwnDevicePending, USK_REQUEST_INTERVAL_MS } from "@/lib/identity/device-link-service";
import { approveLinkPending, approveLinkWithMik, changePolicyWithMik, inspectLink, revokeDeviceWithMik, startCosign, strengthenPolicyWithDsk } from "@/lib/identity/device-linking";
import { DEFAULT_POLICY } from "@/lib/identity/types";
import type { IDeviceListStore } from "@/lib/identity/device-list-store";
import type { HardwareKeys } from "@/lib/identity/hardware-keys";
import type { IOwnIdentityStore } from "@/lib/identity/own-identity-store";
import { FakeIdentityServer } from "@/lib/test/fake-identity-server";
import { finish, newLink, registered, secondActive } from "@/lib/test/link-fixtures";


beforeAll(async () => {
  await ensureSignalInitialized();
});

function timers() {
  const pending: { fn: () => void; ms: number; id: number }[] = [];
  let next = 1;
  return {
    pending,
    setTimer: (fn: () => void, ms: number) => {
      const id = next++;
      pending.push({ fn, ms, id });
      return id;
    },
    clearTimer: (h: unknown) => {
      const i = pending.findIndex((p) => p.id === h);
      if (i >= 0) pending.splice(i, 1);
    },
  };
}

function serviceFor(
  server: FakeIdentityServer,
  phone: { stores: { ownIdentityStore: IOwnIdentityStore; deviceListStore: IDeviceListStore }; hardwareKeys: HardwareKeys },
  clock: { t: number },
  extra: Partial<ConstructorParameters<typeof DeviceLinkService>[0]> = {},
) {
  const t = timers();
  const catchUpGroups = vi.fn(async () => undefined);
  const requestUsk = vi.fn(async () => 1);
  const svc = new DeviceLinkService({
    accountsApi: server.accountsApi,
    linkApi: server.linkSessionsApi,
    ownIdentityStore: phone.stores.ownIdentityStore,
    deviceListStore: phone.stores.deviceListStore,
    hardwareKeys: phone.hardwareKeys,
    catchUpGroups,
    requestUsk,
    now: () => clock.t,
    setTimer: t.setTimer,
    clearTimer: t.clearTimer,
    ...extra,
  });
  return { svc, t, catchUpGroups, requestUsk };
}

describe("DeviceLinkService", () => {
  it("approver view: names decrypted, other device pending with a countdown timer, then active", async () => {
    const server = new FakeIdentityServer();
    const a = await registered(server);
    const b = await newLink(server, "Galaxy Tab");
    const r = await approveLinkPending(a.approver, await inspectLink(server.linkSessionsApi, b.started.qr));
    const clock = { t: Date.now() };
    const { svc, t, catchUpGroups } = serviceFor(server, a, clock);
    await svc.refresh();
    let s = svc.store.getState();
    expect(s.loaded).toBe(true);
    expect(s.hasUsk).toBe(true);
    expect(s.thisDevice).toMatchObject({ deviceId: a.id.own.deviceId, state: "ACTIVE", isThisDevice: true });
    expect(s.pendingOthers).toEqual([expect.objectContaining({ deviceId: b.started.device.deviceId, name: "Galaxy Tab", state: "PENDING", activatesAt: r.activatesAt })]);
    expect(t.pending).toHaveLength(1);
    expect(t.pending[0]!.ms).toBeGreaterThanOrEqual(r.activatesAt - clock.t);

    clock.t = r.activatesAt + 1;
    const fire = t.pending.shift()!;
    fire.fn();
    await svc.refresh();
    s = svc.store.getState();
    expect(s.pendingOthers).toEqual([]);
    expect(s.devices.find((d) => d.deviceId === b.started.device.deviceId)?.state).toBe("ACTIVE");
    expect(t.pending).toHaveLength(0);
    // The approver is the account's first device: no catch-up for it.
    expect(catchUpGroups).not.toHaveBeenCalled();
  });

  it("linked pending device: no USK, names hidden; at activation catches up groups once and asks for the USK (throttled)", async () => {
    const server = new FakeIdentityServer();
    const a = await registered(server);
    const b = await newLink(server);
    const r = await approveLinkPending(a.approver, await inspectLink(server.linkSessionsApi, b.started.qr));
    await finish(server, b);
    const clock = { t: Date.now() };
    const marks = new Set<string>();
    const { svc, catchUpGroups, requestUsk } = serviceFor(server, b, clock, {
      groupsCaughtUp: { has: async (id) => marks.has(id), mark: async (id) => void marks.add(id) },
    });
    await svc.refresh();
    let s = svc.store.getState();
    expect(s.thisDevice?.state).toBe("PENDING");
    expect(s.hasUsk).toBe(false);
    expect(s.devices.every((d) => d.name === null)).toBe(true);
    expect(catchUpGroups).not.toHaveBeenCalled();
    expect(requestUsk).not.toHaveBeenCalled();

    clock.t = r.activatesAt + 1;
    await svc.refresh();
    s = svc.store.getState();
    expect(s.thisDevice?.state).toBe("ACTIVE");
    expect(catchUpGroups).toHaveBeenCalledTimes(1);
    expect(marks.has(b.started.device.deviceId)).toBe(true);
    expect(requestUsk).toHaveBeenCalledTimes(1);

    await svc.refresh();
    expect(catchUpGroups).toHaveBeenCalledTimes(1);
    expect(requestUsk).toHaveBeenCalledTimes(1); // throttled
    clock.t += USK_REQUEST_INTERVAL_MS;
    await svc.refresh();
    expect(requestUsk).toHaveBeenCalledTimes(2);

    // A fresh service (app restart) does not catch up again (persisted mark).
    const again = serviceFor(server, b, clock, { groupsCaughtUp: { has: async (id) => marks.has(id), mark: async (id) => void marks.add(id) } });
    await again.svc.refresh();
    expect(again.catchUpGroups).not.toHaveBeenCalled();
  });

  it("app closed during the wait: first launch after activation still catches up groups", async () => {
    const server = new FakeIdentityServer();
    const a = await registered(server);
    const b = await newLink(server);
    const r = await approveLinkPending(a.approver, await inspectLink(server.linkSessionsApi, b.started.qr));
    await finish(server, b);
    const { svc, catchUpGroups } = serviceFor(server, b, { t: r.activatesAt + 5 });
    await svc.refresh();
    expect(catchUpGroups).toHaveBeenCalledTimes(1);
  });

  it("P2-07: merges own-device app versions from GET /v1/devices/me; failures or junk never break the list", async () => {
    const server = new FakeIdentityServer();
    const a = await registered(server);
    const b = await newLink(server);
    await approveLinkWithMik(a.approver, await inspectLink(server.linkSessionsApi, b.started.qr), { entropy: a.id.recoveryEntropy });
    await finish(server, b);
    const otherId = b.started.device.deviceId;
    const listMyDevices = vi.fn(async () => [
      { deviceId: a.id.own.deviceId, appVersion: "0.4.0" },
      { deviceId: otherId, appVersion: "0.3.9" },
      { deviceId: "not-in-the-verified-list", appVersion: "9.9.9" },
    ]);
    const { svc } = serviceFor(server, a, { t: Date.now() }, { listMyDevices });
    await svc.refresh();
    let s = svc.store.getState();
    expect(s.devices.find((d) => d.isThisDevice)?.appVersion).toBe("0.4.0");
    expect(s.devices.find((d) => d.deviceId === otherId)?.appVersion).toBe("0.3.9");
    expect(s.devices.some((d) => d.deviceId === "not-in-the-verified-list")).toBe(false);

    listMyDevices.mockResolvedValueOnce([{ deviceId: otherId, appVersion: "x".repeat(33) }]);
    await svc.refresh();
    s = svc.store.getState();
    expect(s.devices.find((d) => d.deviceId === otherId)?.appVersion).toBeNull();

    listMyDevices.mockRejectedValueOnce(new Error("offline"));
    await svc.refresh();
    s = svc.store.getState();
    expect(s.error).toBeNull();
    expect(s.devices).toHaveLength(2);
    expect(s.devices.every((d) => d.appVersion === null)).toBe(true);
  });

  it("instant (recovery code) link: ACTIVE with USK, catches up groups, does not ask for the USK", async () => {
    const server = new FakeIdentityServer();
    const a = await registered(server);
    const b = await newLink(server);
    await approveLinkWithMik(a.approver, await inspectLink(server.linkSessionsApi, b.started.qr), { entropy: a.id.recoveryEntropy });
    await finish(server, b);
    const { svc, catchUpGroups, requestUsk } = serviceFor(server, b, { t: Date.now() });
    await svc.refresh();
    expect(svc.store.getState().hasUsk).toBe(true);
    expect(catchUpGroups).toHaveBeenCalledTimes(1);
    expect(requestUsk).not.toHaveBeenCalled();
  });

  it("lists co-sign requests for an active device; concurrent refreshes share one run; reset clears", async () => {
    const server = new FakeIdentityServer();
    const a = await registered(server);
    const a2 = await secondActive(server, a);
    const b = await newLink(server);
    await startCosign(a.approver, await inspectLink(server.linkSessionsApi, b.started.qr));
    const spy = vi.spyOn(server.accountsApi, "getDeviceLists");
    const { svc, t } = serviceFor(server, a2, { t: Date.now() });
    await Promise.all([svc.refresh(), svc.refresh(), svc.refresh()]);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(svc.store.getState().cosignRequests.map((r) => r.newDevice.deviceId)).toEqual([b.started.device.deviceId]);
    svc.reset();
    expect(svc.store.getState().loaded).toBe(false);
    expect(t.pending).toHaveLength(0);
  });

  it("no identity on this phone → empty state; unverifiable chain → error shown", async () => {
    const server = new FakeIdentityServer();
    const blank = await newLink(server);
    const { svc } = serviceFor(server, blank, { t: Date.now() });
    await svc.refresh();
    expect(svc.store.getState().loaded).toBe(false);

    const a = await registered(server);
    const broken = serviceFor(server, a, { t: Date.now() }, {
      accountsApi: { getDeviceLists: async () => [] },
    });
    await broken.svc.refresh();
    expect(broken.svc.store.getState()).toMatchObject({ loaded: true, error: expect.stringMatching(/does not verify/) });
  });

  it("P2-10: clears own device_lists cache and in-memory device names when verified chain omits this device", async () => {
    const server = new FakeIdentityServer();
    const a = await registered(server);
    const otherAccount = await registered(server);
    const b = await newLink(server, "Artin's Tablet");
    await approveLinkWithMik(a.approver, await inspectLink(server.linkSessionsApi, b.started.qr), { entropy: a.id.recoveryEntropy });
    await finish(server, b);

    // Seed another user's cached device list on phone b to verify only own.userId is cleared.
    const otherLatest = (await otherAccount.stores.deviceListStore.latest(otherAccount.id.own.userId))!;
    await b.stores.deviceListStore.save(otherAccount.id.own.userId, otherLatest.signed, Date.now());

    const { svc } = serviceFor(server, b, { t: Date.now() });
    await svc.refresh();
    expect(svc.store.getState().devices.map((d) => d.name)).toContain("Artin's Tablet");
    expect((await b.stores.deviceListStore.chain(a.id.own.userId)).length).toBeGreaterThan(0);

    // Phone a removes phone b with the recovery code.
    await revokeDeviceWithMik(
      {
        accountsApi: server.accountsApi,
        own: a.id.own,
        hardwareKeys: a.hardwareKeys,
        ownIdentityStore: a.stores.ownIdentityStore,
        deviceListStore: a.stores.deviceListStore,
        submit: server.accountsApi,
      },
      b.started.device.deviceId,
      { entropy: a.id.recoveryEntropy.slice() },
    );

    // Phone b reconnects and observes its removal in the verified chain.
    await svc.refresh();
    expect(await b.stores.deviceListStore.chain(a.id.own.userId)).toEqual([]);
    expect(await b.stores.deviceListStore.latest(a.id.own.userId)).toBeNull();
    expect(svc.store.getState()).toMatchObject({
      loaded: true,
      thisDevice: null,
      devices: [],
      pendingOthers: [],
      cosignRequests: [],
      hasUsk: false,
      uskStale: false,
      error: null,
    });
    // Other users' cached device lists are untouched.
    expect((await b.stores.deviceListStore.latest(otherAccount.id.own.userId))?.signed.list.accountId).toBe(otherAccount.id.own.accountId);
  });

  it("P2-10: clears own device_lists cache on 401/403 revoked response, but preserves cache on transient errors", async () => {
    const server = new FakeIdentityServer();
    const a = await registered(server);
    const otherAccount = await registered(server);
    const b = await newLink(server, "Artin's Tablet");
    await approveLinkWithMik(a.approver, await inspectLink(server.linkSessionsApi, b.started.qr), { entropy: a.id.recoveryEntropy });
    await finish(server, b);

    const otherLatest = (await otherAccount.stores.deviceListStore.latest(otherAccount.id.own.userId))!;
    await a.stores.deviceListStore.save(otherAccount.id.own.userId, otherLatest.signed, Date.now());

    let rejectWith: Error | null = null;
    const accountsApi = {
      getDeviceLists: async (userId: string, fromVersion?: number) => {
        if (rejectWith) throw rejectWith;
        return server.accountsApi.getDeviceLists(userId, fromVersion);
      },
    };
    const { svc } = serviceFor(server, a, { t: Date.now() }, { accountsApi });
    await svc.refresh();
    expect(svc.store.getState().devices.map((d) => d.name)).toContain("Artin's Tablet");
    const cachedCount = (await a.stores.deviceListStore.chain(a.id.own.userId)).length;
    expect(cachedCount).toBeGreaterThan(0);

    // Transient 500 error preserves cached device_lists and in-memory devices.
    rejectWith = new ApiError("Server error", 500);
    await svc.refresh();
    expect((await a.stores.deviceListStore.chain(a.id.own.userId)).length).toBe(cachedCount);
    expect(svc.store.getState().devices.length).toBe(2);

    // 401 Unauthorized clears own device_lists cache and drops in-memory devices.
    rejectWith = new ApiError("Unauthorized", 401);
    await svc.refresh();
    expect(await a.stores.deviceListStore.chain(a.id.own.userId)).toEqual([]);
    expect(svc.store.getState()).toMatchObject({
      loaded: true,
      thisDevice: null,
      devices: [],
      pendingOthers: [],
      cosignRequests: [],
      hasUsk: false,
      uskStale: false,
    });
    expect((await a.stores.deviceListStore.latest(otherAccount.id.own.userId))?.signed.list.accountId).toBe(otherAccount.id.own.accountId);

    // Re-seed and verify 403 Forbidden also clears own device_lists cache.
    rejectWith = null;
    await svc.refresh();
    expect((await a.stores.deviceListStore.chain(a.id.own.userId)).length).toBe(cachedCount);
    rejectWith = new ApiError("Forbidden", 403);
    await svc.refresh();
    expect(await a.stores.deviceListStore.chain(a.id.own.userId)).toEqual([]);
    expect(svc.store.getState().devices).toEqual([]);
    expect((await a.stores.deviceListStore.latest(otherAccount.id.own.userId))?.signed.list.accountId).toBe(otherAccount.id.own.accountId);
  });

  it("P2-14: populates policyHistory from verified chain on refresh and clears on revocation or reset", async () => {
    const server = new FakeIdentityServer();
    const a = await registered(server);
    const clock = { t: Date.now() };
    const { svc } = serviceFor(server, a, clock);
    await svc.refresh();
    expect(svc.store.getState().policyHistory).toEqual([]);

    const sub = {
      accountsApi: server.accountsApi,
      submit: server.accountsApi,
      own: a.id.own,
      deviceListStore: a.stores.deviceListStore,
      hardwareKeys: a.hardwareKeys,
      now: () => clock.t,
    };
    clock.t += 1_000;
    await strengthenPolicyWithDsk(sub, { ...DEFAULT_POLICY, pendingWindowHours: 72, addMode: "cosign" });
    clock.t += 1_000;
    await changePolicyWithMik(sub, { pendingWindowHours: 72, addMode: "pending", removeByDevices: "cosign" }, { entropy: a.id.recoveryEntropy.slice() });

    await svc.refresh();
    const history = svc.store.getState().policyHistory;
    expect(history).toHaveLength(2);
    expect(history[0]).toMatchObject({
      version: 3,
      direction: "looser",
      weakens: true,
      signerKind: "MIK",
      signerLabel: "Recovery code",
      changes: ["New devices: two devices → waiting time", "Two-device removal: off → on"],
    });
    expect(history[1]).toMatchObject({
      version: 2,
      direction: "stricter",
      weakens: false,
      signerKind: "DSK",
      signerDeviceIds: [a.id.own.deviceId],
      changes: ["Waiting time: 48 h → 72 h", "New devices: waiting time → two devices"],
    });
    expect(history[1]!.signerLabel.length).toBeGreaterThan(0);

    // reset() clears policyHistory
    svc.reset();
    expect(svc.store.getState().policyHistory).toEqual([]);

    // 401 revocation also clears policyHistory
    await svc.refresh();
    expect(svc.store.getState().policyHistory).toHaveLength(2);
    let reject401 = true;
    const { svc: revokedSvc } = serviceFor(server, a, clock, {
      accountsApi: {
        getDeviceLists: async (userId: string, fromVersion?: number) => {
          if (reject401) throw new ApiError("Unauthorized", 401);
          return server.accountsApi.getDeviceLists(userId, fromVersion);
        },
      },
    });
    reject401 = false;
    await revokedSvc.refresh();
    expect(revokedSvc.store.getState().policyHistory).toHaveLength(2);
    reject401 = true;
    await revokedSvc.refresh();
    expect(revokedSvc.store.getState().policyHistory).toEqual([]);
  });

  it("skips prekey replenish and sealed-sender registration while PENDING, then runs both once before group catch-up on activation (SEC-26)", async () => {
    const server = new FakeIdentityServer();
    const a = await registered(server);
    const b = await newLink(server);
    const r = await approveLinkPending(a.approver, await inspectLink(server.linkSessionsApi, b.started.qr));
    await finish(server, b);

    const clock = { t: Date.now() };
    const order: string[] = [];
    const replenishPreKeys = vi.fn(async () => { order.push("prekeys"); });
    const ensureSealedSenderRegistered = vi.fn(async () => { order.push("sealed"); });
    const catchUpGroups = vi.fn(async () => { order.push("groups"); });
    const { svc } = serviceFor(server, b, clock, {
      replenishPreKeys,
      ensureSealedSenderRegistered,
      catchUpGroups,
    });

    await svc.refresh();
    expect(await isOwnDevicePending({ ownIdentityStore: b.stores.ownIdentityStore, deviceListStore: b.stores.deviceListStore, now: () => clock.t })).toBe(true);
    expect(replenishPreKeys).not.toHaveBeenCalled();
    expect(ensureSealedSenderRegistered).not.toHaveBeenCalled();
    expect(catchUpGroups).not.toHaveBeenCalled();

    clock.t = r.activatesAt + 1;
    expect(await isOwnDevicePending({ ownIdentityStore: b.stores.ownIdentityStore, deviceListStore: b.stores.deviceListStore, now: () => clock.t })).toBe(false);
    await svc.refresh();
    expect(order).toEqual(["prekeys", "sealed", "groups"]);

    // Subsequent refreshes do not re-run activation hooks.
    await svc.refresh();
    expect(replenishPreKeys).toHaveBeenCalledTimes(1);
    expect(ensureSealedSenderRegistered).toHaveBeenCalledTimes(1);
    expect(catchUpGroups).toHaveBeenCalledTimes(1);
  });
});
