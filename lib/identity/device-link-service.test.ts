/**
 * DeviceLinkService (step 8 client state): device list view with names, pending countdown timer,
 * pending → active transition (group catch-up once, USK request throttled), co-sign requests,
 * reset. Fresh accounts per test; time is injected (no real waiting).
 */
import { beforeAll, describe, expect, it, vi } from "vitest";

import { ensureSignalInitialized } from "@/lib/crypto/init-signal";
import { DeviceLinkService, USK_REQUEST_INTERVAL_MS } from "@/lib/identity/device-link-service";
import { approveLinkPending, approveLinkWithMik, inspectLink, startCosign } from "@/lib/identity/device-linking";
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
});
