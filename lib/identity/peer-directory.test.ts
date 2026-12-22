/**
 * Step 9: PeerDirectory against an in-memory fake server. Each test builds its own accounts,
 * chains and stores (no shared fixtures).
 */
import { randomUUID } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import { MemoryContactTrustStore } from "@/lib/identity/contact-trust-store";
import { DEFAULT_POLICY, type DevicePolicy } from "@/lib/identity/types";
import { buildDeviceList, accountKeysOf, mikAddDevice, mikCertifiedEntry, sealDeviceName, signListWithMik } from "@/lib/identity/device-list";
import { MemoryDeviceListStore } from "@/lib/identity/device-list-store";
import { listHash } from "@/lib/identity/hash";
import { IdentityAlertStore } from "@/lib/identity/identity-alerts";
import { MemoryOwnIdentityStore } from "@/lib/identity/own-identity-store";
import { PeerDirectory, UnverifiedDeviceError, type KtInclusionChecker } from "@/lib/identity/peer-directory";
import { fakeAccount, fakeDevice, fakeListServer, ownIdentityOf, type FakeAccount } from "@/lib/test/chain-fixtures";

async function setup(
  opts: { me?: FakeAccount; kt?: KtInclusionChecker; now?: () => number; onDevicesShrunk?: (userId: string, c: { removed: string[]; rekeyed: string[] }) => Promise<void> } = {},
) {
  const me = opts.me ?? (await fakeAccount(1));
  const server = fakeListServer(me);
  const stores = {
    lists: new MemoryDeviceListStore(),
    trust: new MemoryContactTrustStore(),
    own: new MemoryOwnIdentityStore(),
  };
  await stores.own.save(ownIdentityOf(me, me.devices[0]!.deviceId));
  const alerts = new IdentityAlertStore(() => 1_000);
  const make = () =>
    new PeerDirectory({
      accountsApi: server.accountsApi,
      deviceListStore: stores.lists,
      trustStore: stores.trust,
      ownIdentityStore: stores.own,
      alerts,
      kt: opts.kt ?? null,
      now: opts.now,
      maxAgeMs: 0,
      onDevicesShrunk: opts.onDevicesShrunk,
    });
  return { me, server, stores, alerts, dir: make(), make };
}

const ids = (xs: { deviceId: string }[]) => xs.map((x) => x.deviceId).sort();

describe("PeerDirectory (step 9 verified device lists)", () => {
  it("pins a contact's MIK on first sight (TOFU) and returns its active devices without alerts", async () => {
    const { server, stores, alerts, dir } = await setup();
    const bob = await fakeAccount(2);
    server.add(bob);
    const v = await dir.verifiedDevices(bob.userId);
    expect(v.blocked).toBeNull();
    expect(ids(v.devices)).toEqual(ids(bob.devices));
    expect(v.devices.find((d) => d.deviceId === bob.devices[0]!.deviceId)!.identityKey).toEqual(bob.devices[0]!.identityKey);
    const trust = (await stores.trust.get(bob.userId))!;
    expect(trust.mikPublic).toEqual(bob.mik.publicKey);
    expect(trust.ackVersion).toBe(2);
    expect(trust.strict).toBe(false);
    expect(alerts.list()).toEqual([]);
    expect((await stores.lists.chain(bob.userId)).map((s) => s.signed.list.version)).toEqual([1, 2]);
  });

  it("a device add raises an alert (critical for a single-device contact) and, by default, the device receives", async () => {
    const { server, alerts, dir } = await setup();
    const bob = await fakeAccount(1);
    server.add(bob);
    await dir.verifiedDevices(bob.userId);
    const extra = bob.addDevice();
    const v = await dir.verifiedDevices(bob.userId);
    expect(ids(v.devices)).toEqual(ids(bob.devices));
    const [a] = alerts.list("contact_device_added");
    expect(a).toMatchObject({ userId: bob.userId, severity: "critical", version: 2, key: `${bob.userId}:${extra.deviceId}` });
    expect(alerts.unseenFor(bob.userId)).toHaveLength(1);
    // A second add on a now multi-device account is a plain warning.
    bob.addDevice();
    await dir.verifiedDevices(bob.userId);
    expect(alerts.list("contact_device_added").map((x) => x.severity)).toEqual(["critical", "warning"]);
  });

  it("strict mode withholds devices added after the acknowledged version until the user acknowledges", async () => {
    const { server, alerts, dir } = await setup();
    const bob = await fakeAccount(1);
    server.add(bob);
    await dir.verifiedDevices(bob.userId);
    await dir.setStrict(bob.userId, true);
    const first = bob.devices[0]!;
    const extra = bob.addDevice();
    const v = await dir.verifiedDevices(bob.userId);
    expect(ids(v.devices)).toEqual([first.deviceId]);
    expect(ids(v.withheld)).toEqual([extra.deviceId]);
    expect(await dir.requireSendable(bob.userId, first.deviceId)).toEqual(first.identityKey);
    await expect(dir.requireSendable(bob.userId, extra.deviceId)).rejects.toMatchObject({ name: "UnverifiedDeviceError", reason: "withheld" });
    expect(ids(await dir.sendableDevices(bob.userId))).toEqual([first.deviceId]);
    // The alert is raised in strict mode too (alerts are always on).
    expect(alerts.list("contact_device_added")).toHaveLength(1);
    await dir.acknowledge(bob.userId);
    expect(ids((await dir.verifiedDevices(bob.userId)).devices)).toEqual(ids(bob.devices));
    expect(alerts.unseenFor(bob.userId)).toEqual([]);
    // Turning strict off again sends to everything active.
    await dir.setStrict(bob.userId, false);
    bob.addDevice();
    expect((await dir.verifiedDevices(bob.userId)).devices).toHaveLength(3);
  });

  it("a removed device stops receiving and raises a removal alert", async () => {
    const { server, alerts, dir } = await setup();
    const bob = await fakeAccount(2);
    server.add(bob);
    await dir.verifiedDevices(bob.userId);
    const gone = bob.devices[1]!;
    bob.revoke(gone.deviceId);
    expect(ids((await dir.verifiedDevices(bob.userId)).devices)).toEqual([bob.devices[0]!.deviceId]);
    expect(alerts.list("contact_device_removed")[0]).toMatchObject({ userId: bob.userId, key: `${bob.userId}:${gone.deviceId}` });
    await expect(dir.requireSendable(bob.userId, gone.deviceId)).rejects.toMatchObject({ reason: "not_active" });
  });

  it("a device id the list never had (ghost) is refused after one forced refresh", async () => {
    const { server, dir } = await setup();
    const bob = await fakeAccount(1);
    server.add(bob);
    await dir.verifiedDevices(bob.userId);
    const before = server.calls.length;
    const ghost = randomUUID();
    await expect(dir.requireSendable(bob.userId, ghost)).rejects.toBeInstanceOf(UnverifiedDeviceError);
    expect(server.calls.length).toBeGreaterThan(before);
  });

  it("a different MIK for a pinned contact blocks sending, alerts, and is accepted only explicitly (re-pin)", async () => {
    const { server, stores, alerts, dir } = await setup();
    const bob = await fakeAccount(2);
    server.add(bob);
    await dir.verifiedDevices(bob.userId);
    // The server now presents a whole new account (new MIK) under bob's user id, longer than what
    // we saw (a shorter one is never even fetched: we only ask for versions after ours).
    const impostor = await fakeAccount(3, { userId: bob.userId });
    server.override(bob.userId, impostor.chain);
    const v = await dir.verifiedDevices(bob.userId);
    expect(v.blocked).toBe("mik_changed");
    expect(v.devices).toEqual([]);
    await expect(dir.sendableDevices(bob.userId)).rejects.toMatchObject({ reason: "mik_changed" });
    await expect(dir.requireSendable(bob.userId, bob.devices[0]!.deviceId)).rejects.toMatchObject({ reason: "mik_changed" });
    const [a] = alerts.list("contact_mik_changed");
    expect(a).toMatchObject({ userId: bob.userId, severity: "critical" });
    expect((await stores.trust.get(bob.userId))!.mikChangedTo).toEqual(impostor.mik.publicKey);
    // Re-checking does not raise it twice.
    await dir.verifiedDevices(bob.userId);
    expect(alerts.list("contact_mik_changed")).toHaveLength(1);

    await dir.acceptMikChange(bob.userId);
    const after = await dir.verifiedDevices(bob.userId);
    expect(after.blocked).toBeNull();
    expect(ids(after.devices)).toEqual(ids(impostor.devices));
    const trust = (await stores.trust.get(bob.userId))!;
    expect(trust.mikPublic).toEqual(impostor.mik.publicKey);
    expect(trust.mikChangedTo).toBeNull();
    expect(trust.crossSig).toBeNull();
    expect(alerts.unseenFor(bob.userId)).toEqual([]);
  });

  it("a rewritten history under the same MIK is not adopted: last verified devices stay, chain alert raised", async () => {
    const { server, alerts, dir } = await setup();
    const bob = await fakeAccount(1);
    server.add(bob);
    bob.addDevice();
    await dir.verifiedDevices(bob.userId);
    // Fork from v1: v2' and v3' are validly MIK-signed but do not extend the v2 we saw.
    const v1 = bob.chain[0]!;
    const x = fakeDevice();
    const y = fakeDevice();
    const v2b = mikAddDevice({ mik: bob.mik, prev: v1, device: x, encName: sealDeviceName(bob.usk.seed, x.deviceId, "x"), issuedAt: Date.now() + 10 }).signed;
    const v3b = mikAddDevice({ mik: bob.mik, prev: v2b, device: y, encName: sealDeviceName(bob.usk.seed, y.deviceId, "y"), issuedAt: Date.now() + 11 }).signed;
    server.override(bob.userId, [v1, v2b, v3b]);
    const v = await dir.verifiedDevices(bob.userId);
    expect(ids(v.devices)).toEqual(ids(bob.devices));
    expect(v.version).toBe(2);
    expect(alerts.list("contact_chain_invalid")[0]).toMatchObject({ userId: bob.userId, version: 3 });
    expect(alerts.list("contact_mik_changed")).toEqual([]);
  });

  it("a contact changing how devices are approved raises an info alert (stricter) or a warning (weaker); no device alert", async () => {
    const { server, alerts, dir } = await setup();
    const bob = await fakeAccount(2);
    server.add(bob);
    await dir.verifiedDevices(bob.userId);
    const strict: DevicePolicy = { pendingWindowHours: 72, addMode: "cosign", removeByDevices: "off" };
    bob.setPolicy(strict);
    expect(ids((await dir.verifiedDevices(bob.userId)).devices)).toEqual(ids(bob.devices));
    const first = alerts.list("contact_policy_changed");
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ userId: bob.userId, severity: "info", version: 3, key: `${bob.userId}:3` });
    expect(alerts.list("contact_device_added")).toEqual([]);
    bob.setPolicy(DEFAULT_POLICY);
    await dir.verifiedDevices(bob.userId);
    const all = alerts.list("contact_policy_changed");
    expect(all.map((a) => a.severity)).toEqual(["info", "warning"]);
    // The same version is never alerted twice, and a plain re-fetch raises nothing new.
    await dir.verifiedDevices(bob.userId, { force: true });
    expect(alerts.list("contact_policy_changed")).toHaveLength(2);
  });

  it("a server cannot slip a policy-violating list past us: a pending add to an account that requires two devices is not adopted", async () => {
    const { server, alerts, dir } = await setup();
    const bob = await fakeAccount(2);
    server.add(bob);
    bob.setPolicy({ pendingWindowHours: 48, addMode: "cosign", removeByDevices: "off" });
    await dir.verifiedDevices(bob.userId);
    const good = bob.chain.length;
    // A list a malicious server (or a stolen phone) would need: a PENDING device although the account says "two devices".
    const prev = bob.latest();
    const d = fakeDevice();
    const t = prev.list.issuedAt + 10;
    const entry = { ...mikCertifiedEntry(bob.mik, bob.userId, d, prev.list.version + 1, sealDeviceName(bob.usk.seed, d.deviceId, "x")), state: "PENDING" as const, activatesAt: t + 48 * 3600_000 };
    const bad = signListWithMik(bob.mik, buildDeviceList({ prev, account: accountKeysOf(prev.list), devices: [...prev.list.devices, entry], issuedAt: t })).signed;
    server.override(bob.userId, [...bob.chain, bad]);
    const v = await dir.verifiedDevices(bob.userId, { force: true });
    expect(v.version).toBe(prev.list.version);
    expect(ids(v.devices)).toEqual(ids(bob.devices));
    expect(good).toBe(prev.list.version);
    expect(alerts.list("contact_chain_invalid")[0]).toMatchObject({ userId: bob.userId, version: bad.list.version });
    expect(alerts.list("contact_device_added")).toEqual([]);
  });

  it("pages through long chains (100 per page) and, after a restart, fetches only the delta", async () => {
    const { server, stores, dir, make } = await setup();
    const bob = await fakeAccount(1);
    server.add(bob);
    for (let i = 0; i < 60; i++) bob.revoke(bob.addDevice().deviceId); // v121
    expect(bob.latest().list.version).toBe(121);
    const v = await dir.verifiedDevices(bob.userId);
    expect(v.version).toBe(121);
    expect(server.calls.filter((c) => c.userId === bob.userId).map((c) => c.fromVersion)).toEqual([1, 101]);
    expect(await stores.lists.chain(bob.userId)).toHaveLength(121);

    server.calls.length = 0;
    bob.addDevice();
    const restarted = make();
    const again = await restarted.verifiedDevices(bob.userId);
    expect(again.version).toBe(122);
    expect(server.calls.map((c) => c.fromVersion)).toEqual([122]);
  });

  it("with KT on, every new version must be in the log; a missing one is not adopted", async () => {
    const included = new Set<string>();
    const kt = { enabled: true, verifyInclusion: vi.fn(async (u: string, v: number, h: Uint8Array) => included.has(`${u}:${v}:${Buffer.from(h).toString("hex")}`)) };
    const { server, dir } = await setup({ kt });
    const bob = await fakeAccount(1);
    server.add(bob);
    const mark = (s = bob.latest()) => included.add(`${bob.userId}:${s.list.version}:${Buffer.from(listHash(s.body)).toString("hex")}`);
    mark();
    expect((await dir.verifiedDevices(bob.userId)).version).toBe(1);
    expect(kt.verifyInclusion).toHaveBeenCalledWith(bob.userId, 1, listHash(bob.chain[0]!.body), bob.chain[0]!.list.issuedAt);

    const hidden = bob.addDevice(); // v2 not in the log
    const v = await dir.verifiedDevices(bob.userId);
    expect(v.version).toBe(1);
    expect(ids(v.devices)).not.toContain(hidden.deviceId);
    mark();
    expect(ids((await dir.verifiedDevices(bob.userId)).devices)).toContain(hidden.deviceId);
    // Only new versions are checked.
    expect(kt.verifyInclusion.mock.calls.map((c) => c[1])).toEqual([1, 2, 2]);
  });

  it("our own account is pinned to our own MIK (a substituted chain is never adopted)", async () => {
    const { me, server, alerts, dir } = await setup();
    const other = me.addDevice();
    expect(ids(await dir.sendableDevices(me.userId))).toEqual(ids(me.devices));
    expect(ids(await dir.sendableDevices(me.userId))).toContain(other.deviceId);

    const fresh = await setup();
    const fake = await fakeAccount(2, { userId: fresh.me.userId });
    fresh.server.override(fresh.me.userId, fake.chain);
    const v = await fresh.dir.verifiedDevices(fresh.me.userId);
    expect(v.blocked).toBe("no_verified_list");
    expect(fresh.alerts.list("contact_mik_changed")).toEqual([]);
    expect(fresh.alerts.list("contact_chain_invalid")[0]).toMatchObject({ userId: fresh.me.userId });
    expect(server.calls.every((c) => c.userId === me.userId)).toBe(true);
    expect(alerts.list()).toEqual([]);
  });

  it("verifySender: active → its key; unknown → alert + unknown_device; unreachable with nothing cached → unavailable", async () => {
    const { server, alerts, dir } = await setup();
    const bob = await fakeAccount(1);
    server.add(bob);
    expect(await dir.verifySender(bob.userId, bob.devices[0]!.deviceId)).toEqual({ ok: true, identityKey: bob.devices[0]!.identityKey });
    const stranger = randomUUID();
    expect(await dir.verifySender(bob.userId, stranger)).toEqual({ ok: false, reason: "unknown_device" });
    expect(alerts.list("unknown_sender_device")[0]).toMatchObject({ userId: bob.userId, key: `${bob.userId}:${stranger}` });

    const carol = await fakeAccount(1);
    server.add(carol);
    server.setFailing(true);
    expect(await dir.verifySender(carol.userId, carol.devices[0]!.deviceId)).toEqual({ ok: false, reason: "unavailable" });
    // Offline with a cached list: the last verified devices keep working.
    expect((await dir.verifySender(bob.userId, bob.devices[0]!.deviceId)).ok).toBe(true);
  });

  it("refuses a server that serves another account's lists or skips versions", async () => {
    const { server, dir } = await setup();
    const bob = await fakeAccount(1);
    const carol = await fakeAccount(2);
    server.add(bob);
    server.override(bob.userId, carol.chain);
    expect((await dir.verifiedDevices(bob.userId)).blocked).toBe("no_verified_list");
    server.override(bob.userId, null);
    bob.addDevice();
    bob.addDevice();
    server.override(bob.userId, [bob.chain[0]!, bob.chain[2]!]);
    expect((await dir.verifiedDevices(bob.userId)).blocked).toBe("no_verified_list");
    server.override(bob.userId, null);
    expect((await dir.verifiedDevices(bob.userId)).devices).toHaveLength(3);
  });

  it("notifies subscribers and invalidate() forces the next read to fetch", async () => {
    const { server, dir } = await setup();
    const p = new PeerDirectory({
      accountsApi: server.accountsApi,
      deviceListStore: new MemoryDeviceListStore(),
      trustStore: new MemoryContactTrustStore(),
      ownIdentityStore: new MemoryOwnIdentityStore(),
      alerts: new IdentityAlertStore(),
      maxAgeMs: 60_000,
    });
    void dir;
    const bob = await fakeAccount(1);
    server.add(bob);
    const seen: string[] = [];
    p.subscribe((u) => seen.push(u));
    await p.verifiedDevices(bob.userId);
    bob.addDevice();
    expect((await p.verifiedDevices(bob.userId)).devices).toHaveLength(1); // cached (60 s)
    p.invalidate(bob.userId);
    expect((await p.verifiedDevices(bob.userId)).devices).toHaveLength(2);
    expect(seen).toEqual([bob.userId, bob.userId]);
  });

  it("a device key rotated by the owner blocks sending (alert: rotated by owner) until the user accepts", async () => {
    const { server, alerts, dir } = await setup();
    const bob = await fakeAccount(2);
    server.add(bob);
    await dir.verifiedDevices(bob.userId);
    const target = bob.devices[1]!;
    const newKey = bob.rekey(target.deviceId);
    const v = await dir.verifiedDevices(bob.userId);
    expect(v.blocked).toBe("identity_changed");
    expect(v.devices).toEqual([]);
    await expect(dir.sendableDevices(bob.userId)).rejects.toMatchObject({ name: "UnverifiedDeviceError", reason: "identity_changed" });
    await expect(dir.requireSendable(bob.userId, bob.devices[0]!.deviceId)).rejects.toMatchObject({ reason: "identity_changed" });
    const [a] = alerts.list("contact_identity_key_changed");
    expect(a).toMatchObject({ userId: bob.userId, severity: "critical", title: "device key rotated by owner" });
    expect(a!.detail).toMatch(/rotated by its owner/);
    // Inbound from the re-keyed device still verifies (against the new key).
    expect(await dir.verifySender(bob.userId, target.deviceId)).toEqual({ ok: true, identityKey: newKey });

    await dir.acknowledge(bob.userId);
    const after = await dir.verifiedDevices(bob.userId);
    expect(after.blocked).toBeNull();
    expect(await dir.requireSendable(bob.userId, target.deviceId)).toEqual(newKey);
    expect(alerts.unseenFor(bob.userId)).toHaveLength(0);
    // A later rotation blocks again.
    bob.rekey(bob.devices[0]!.deviceId);
    expect((await dir.verifiedDevices(bob.userId)).blocked).toBe("identity_changed");
  });

  it("reports removed and re-keyed devices (contacts and ourselves) to onDevicesShrunk, never plain adds", async () => {
    const seen: { userId: string; removed: string[]; rekeyed: string[] }[] = [];
    const me = await fakeAccount(2);
    const { server, dir } = await setup({ me, onDevicesShrunk: async (userId, c) => void seen.push({ userId, ...c }) });
    const bob = await fakeAccount(2);
    server.add(bob);
    await dir.verifiedDevices(bob.userId);
    await dir.verifiedDevices(me.userId);
    bob.addDevice();
    await dir.verifiedDevices(bob.userId);
    await dir.settled();
    expect(seen).toEqual([]);

    const gone = bob.devices[0]!.deviceId;
    bob.revoke(gone);
    await dir.verifiedDevices(bob.userId);
    const rk = bob.devices[0]!.deviceId;
    bob.rekey(rk);
    await dir.verifiedDevices(bob.userId);
    const mine = me.devices[1]!.deviceId;
    me.revoke(mine);
    await dir.verifiedDevices(me.userId);
    await dir.settled();
    expect(seen).toEqual([
      { userId: bob.userId, removed: [gone], rekeyed: [] },
      { userId: bob.userId, removed: [], rekeyed: [rk] },
      { userId: me.userId, removed: [mine], rekeyed: [] },
    ]);
  });

  it("P2-14: policyHistoryFor returns verified contact rule-change history newest-first without exposing device names", async () => {
    const { server, dir } = await setup();
    const bob = await fakeAccount(2);
    server.add(bob);
    await dir.verifiedDevices(bob.userId);
    expect(await dir.policyHistoryFor(bob.userId)).toEqual([]);

    bob.setPolicy({ pendingWindowHours: 72, addMode: "cosign", removeByDevices: "off" });
    await dir.verifiedDevices(bob.userId);
    bob.setPolicy({ pendingWindowHours: 48, addMode: "pending", removeByDevices: "cosign" });
    await dir.verifiedDevices(bob.userId);

    const history = await dir.policyHistoryFor(bob.userId);
    expect(history).toHaveLength(2);
    expect(history[0]).toMatchObject({
      version: 4,
      direction: "looser",
      weakens: true,
      signerKind: "MIK",
      signerLabel: "Recovery code",
      changes: [
        "Waiting time: 72 h → 48 h",
        "New devices: two devices → waiting time",
        "Two-device removal: off → on",
      ],
    });
    expect(history[1]).toMatchObject({
      version: 3,
      direction: "stricter",
      weakens: false,
      changes: [
        "Waiting time: 48 h → 72 h",
        "New devices: waiting time → two devices",
      ],
    });
    // Contact history never exposes own-account device names.
    expect(["Recovery code", "Device", "Two devices"]).toContain(history[1]!.signerLabel);
  });
});
