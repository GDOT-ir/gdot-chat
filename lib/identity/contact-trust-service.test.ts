/**
 * Step 9: MIK safety number, USK cross-signing ("Mark verified"), sync of cross-signatures to our
 * own devices, and the one-time migration of the old per-device "verified" flag. Every test makes
 * its own accounts, phones and stores.
 */
import { randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";

import { protocolAddressId } from "@/lib/crypto/signal-address";
import { USK_PRIVATE_AAD } from "@/lib/identity/account-setup";
import { CONTACT_SYNC_REQUEST_TYPE, CONTACT_UNVERIFIED_TYPE, CONTACT_VERIFIED_TYPE, ContactTrustService } from "@/lib/identity/contact-trust-service";
import { MemoryContactTrustStore } from "@/lib/identity/contact-trust-store";
import { mikSafetyNumber, signContact } from "@/lib/identity/contact-verification";
import { MemoryDeviceListStore } from "@/lib/identity/device-list-store";
import { HardwareKeys, IDENTITY_WRAP_ALIAS } from "@/lib/identity/hardware-keys";
import { IdentityAlertStore } from "@/lib/identity/identity-alerts";
import { MemoryOwnIdentityStore } from "@/lib/identity/own-identity-store";
import { PeerDirectory } from "@/lib/identity/peer-directory";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import { bytesToBase64 } from "@/lib/crypto/encoding";
import { fakeAccount, fakeListServer, ownIdentityOf, type FakeAccount } from "@/lib/test/chain-fixtures";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";
import { MemoryIdentityStore } from "@/lib/test/memory-stores";

type Sent = { recipientUserId: string; recipientDeviceId: string; plaintext: string };

async function phone(me: FakeAccount, deviceId: string, server: ReturnType<typeof fakeListServer>, opts: { withUsk?: boolean; released?: { userId: string; deviceIds: string[] }[]; accepted?: string[] } = {}) {
  const hardwareKeys = new HardwareKeys({ native: new MemoryNativeKeyBackend("STRONGBOX"), software: new SoftwareKeyBackend(new MemorySecretStorage()) });
  const wrapped = opts.withUsk === false ? new Uint8Array(0) : await hardwareKeys.wrap(IDENTITY_WRAP_ALIAS, me.usk.seed.slice(), USK_PRIVATE_AAD);
  const own = new MemoryOwnIdentityStore();
  await own.save(ownIdentityOf(me, deviceId, wrapped));
  const trustStore = new MemoryContactTrustStore();
  const alerts = new IdentityAlertStore();
  const identityStore = new MemoryIdentityStore();
  const directory = new PeerDirectory({
    accountsApi: server.accountsApi,
    deviceListStore: new MemoryDeviceListStore(),
    trustStore,
    ownIdentityStore: own,
    alerts,
    maxAgeMs: 0,
  });
  const sent: Sent[] = [];
  const service = new ContactTrustService({
    directory,
    trustStore,
    ownIdentityStore: own,
    hardwareKeys,
    alerts,
    identityStore,
    distribute: async (m) => void sent.push(m),
    onDevicesReleased: opts.released ? async (userId, deviceIds) => void opts.released!.push({ userId, deviceIds }) : undefined,
    onIdentityAccepted: opts.accepted ? async (userId) => void opts.accepted!.push(userId) : undefined,
    now: () => 1_700_000_000_000,
  });
  return { deviceId, own, trustStore, alerts, identityStore, directory, service, sent, hardwareKeys };
}

async function world() {
  const me = await fakeAccount(2);
  const bob = await fakeAccount(1);
  const server = fakeListServer(me, bob);
  const a = await phone(me, me.devices[0]!.deviceId, server);
  const b = await phone(me, me.devices[1]!.deviceId, server);
  return { me, bob, server, a, b };
}

const deliver = (to: Awaited<ReturnType<typeof phone>>, from: Awaited<ReturnType<typeof phone>>, userId: string, m: Sent) =>
  to.service.handleControl(m.plaintext, { senderUserId: userId, senderDeviceId: from.deviceId, channel: "direct" });

describe("MIK safety number", () => {
  it("is 60 digits, the same on both sides, unchanged by device changes and different for another MIK", async () => {
    const x = await fakeAccount(1);
    const y = await fakeAccount(1);
    const xy = mikSafetyNumber({ userId: x.userId, mikPublic: x.mik.publicKey }, { userId: y.userId, mikPublic: y.mik.publicKey });
    const yx = mikSafetyNumber({ userId: y.userId, mikPublic: y.mik.publicKey }, { userId: x.userId, mikPublic: x.mik.publicKey });
    expect(xy).toMatch(/^\d{60}$/);
    expect(yx).toBe(xy);
    y.addDevice();
    expect(mikSafetyNumber({ userId: x.userId, mikPublic: x.mik.publicKey }, { userId: y.userId, mikPublic: y.mik.publicKey })).toBe(xy);
    const z = await fakeAccount(1, { userId: y.userId });
    expect(mikSafetyNumber({ userId: x.userId, mikPublic: x.mik.publicKey }, { userId: y.userId, mikPublic: z.mik.publicKey })).not.toBe(xy);
  });
});

describe("ContactTrustService", () => {
  it("status shows the shared safety number; Mark verified cross-signs and survives the contact adding a device", async () => {
    const { me, bob, a } = await world();
    const before = await a.service.status(bob.userId);
    expect(before.verified).toBe(false);
    expect(before.sendBlocked).toBeNull();
    expect(before.safetyNumber).toBe(mikSafetyNumber({ userId: me.userId, mikPublic: me.mik.publicKey }, { userId: bob.userId, mikPublic: bob.mik.publicKey }));
    await a.service.markVerified(bob.userId);
    expect((await a.service.status(bob.userId)).verified).toBe(true);
    bob.addDevice();
    const after = await a.service.status(bob.userId);
    expect(after.verified).toBe(true);
    expect(after.deviceCount).toBe(2);
    expect(after.unseenAlerts.map((x) => x.kind)).toEqual(["contact_device_added"]);
    await a.service.unverify(bob.userId);
    expect((await a.service.status(bob.userId)).verified).toBe(false);
  });

  it("a cross-signature by a different USK, or over another MIK, does not count as verified", async () => {
    const { bob, a } = await world();
    await a.service.status(bob.userId);
    const trust = (await a.trustStore.get(bob.userId))!;
    const own = (await a.own.get())!;
    const stranger = await fakeAccount(1);
    await a.trustStore.save({ ...trust, crossSig: signContact(stranger.usk.seed, own.userId, bob.userId, trust.mikPublic, 5), crossSignedAt: 5 });
    expect((await a.service.status(bob.userId)).verified).toBe(false);
    const otherMik = await fakeAccount(1);
    await a.trustStore.save({ ...trust, crossSig: signContact((await fakeAccount(1)).usk.seed, own.userId, bob.userId, otherMik.mik.publicKey, 5), crossSignedAt: 5 });
    expect((await a.service.status(bob.userId)).verified).toBe(false);
  });

  it("accepting a key change or verifying reports the accepted identity (groups re-check their pins)", async () => {
    const me = await fakeAccount(2);
    const bob = await fakeAccount(1);
    const server = fakeListServer(me, bob);
    const accepted: string[] = [];
    const a = await phone(me, me.devices[0]!.deviceId, server, { accepted });
    await a.service.markVerified(bob.userId);
    expect(accepted).toEqual([bob.userId]);
    server.override(bob.userId, (await fakeAccount(3, { userId: bob.userId })).chain);
    await a.service.status(bob.userId);
    await expect(a.service.markVerified(bob.userId)).rejects.toThrow(/new identity/);
    expect(accepted).toEqual([bob.userId]); // a refused verify reports nothing
    await a.service.acceptMikChange(bob.userId);
    expect(accepted).toEqual([bob.userId, bob.userId]);
  });

  it("a MIK change voids verification and blocks; accepting it re-pins unverified", async () => {
    const { bob, server, a } = await world();
    await a.service.markVerified(bob.userId);
    const impostor = await fakeAccount(3, { userId: bob.userId });
    server.override(bob.userId, impostor.chain);
    const s = await a.service.status(bob.userId);
    expect(s.mikChanged).toBe(true);
    expect(s.sendBlocked).toBe("mik_changed");
    expect(s.verified).toBe(false);
    expect(s.deviceCount).toBe(0);
    await expect(a.service.markVerified(bob.userId)).rejects.toThrow(/new identity/);
    await a.service.acceptMikChange(bob.userId);
    const after = await a.service.status(bob.userId);
    expect(after.mikChanged).toBe(false);
    expect(after.sendBlocked).toBeNull();
    expect(after.verified).toBe(false);
    expect(after.deviceCount).toBe(3);
  });

  it("a device without the USK (linked, still pending its key) cannot verify", async () => {
    const me = await fakeAccount(1);
    const bob = await fakeAccount(1);
    const server = fakeListServer(me, bob);
    const p = await phone(me, me.devices[0]!.deviceId, server, { withUsk: false });
    await expect(p.service.markVerified(bob.userId)).rejects.toThrow(/can.t verify contacts yet/);
  });

  it("syncs the cross-signature to our other active device, which checks it against our USK", async () => {
    const { me, bob, a, b } = await world();
    await a.service.markVerified(bob.userId);
    expect(a.sent.map((m) => m.recipientDeviceId)).toEqual([b.deviceId]);
    const msg = JSON.parse(a.sent[0]!.plaintext);
    expect(msg.t).toBe(CONTACT_VERIFIED_TYPE);
    expect(await deliver(b, a, me.userId, a.sent[0]!)).toBe(true);
    expect((await b.service.status(bob.userId)).verified).toBe(true);

    // Unverify syncs too.
    await a.service.unverify(bob.userId);
    const un = a.sent.find((m) => JSON.parse(m.plaintext).t === CONTACT_UNVERIFIED_TYPE)!;
    await deliver(b, a, me.userId, un);
    expect((await b.service.status(bob.userId)).verified).toBe(false);
  });

  it("ignores sync messages that are forged, about another MIK, from another account or from a non-active device", async () => {
    const { me, bob, a, b, server } = await world();
    await b.service.status(bob.userId);
    const own = (await a.own.get())!;
    const trust = (await b.trustStore.get(bob.userId))!;
    const forged = await fakeAccount(1);
    const bad = (seed: Uint8Array, mik: Uint8Array) =>
      JSON.stringify({ t: CONTACT_VERIFIED_TYPE, peerUserId: bob.userId, mikBase64: bytesToBase64(mik), at: 9, sigBase64: bytesToBase64(signContact(seed, own.userId, bob.userId, mik, 9)) });
    const ctx = { senderUserId: me.userId, senderDeviceId: a.deviceId, channel: "direct" as const };
    expect(await b.service.handleControl(bad(forged.usk.seed, trust.mikPublic), ctx)).toBe(true);
    expect(await b.service.handleControl(bad(me.usk.seed, forged.mik.publicKey), ctx)).toBe(true);
    expect(await b.service.handleControl(bad(me.usk.seed, trust.mikPublic), { ...ctx, senderUserId: bob.userId })).toBe(true);
    expect(await b.service.handleControl(bad(me.usk.seed, trust.mikPublic), { ...ctx, senderDeviceId: randomUUID() })).toBe(true);
    expect(await b.service.handleControl(bad(me.usk.seed, trust.mikPublic), { ...ctx, channel: "group" as never })).toBe(true);
    expect((await b.service.status(bob.userId)).verified).toBe(false);
    // The genuine one (our USK, pinned MIK, active own device) is accepted.
    expect(await b.service.handleControl(bad(me.usk.seed, trust.mikPublic), ctx)).toBe(true);
    expect((await b.service.status(bob.userId)).verified).toBe(true);
    // Unrelated plaintext is not consumed.
    expect(await b.service.handleControl("hello", ctx)).toBe(false);
    void server;
  });

  it("shareAllWith sends every verified contact to one device only", async () => {
    const { me, bob, server, a, b } = await world();
    const carol = await fakeAccount(1);
    const dave = await fakeAccount(1);
    server.add(carol);
    server.add(dave);
    await a.service.markVerified(bob.userId);
    await a.service.markVerified(carol.userId);
    await a.service.status(dave.userId); // pinned, not verified
    a.sent.length = 0;
    expect(await a.service.shareAllWith(b.deviceId)).toBe(2);
    expect(new Set(a.sent.map((m) => m.recipientDeviceId))).toEqual(new Set([b.deviceId]));
    for (const m of a.sent) await deliver(b, a, me.userId, m);
    expect((await b.service.status(bob.userId)).verified).toBe(true);
    expect((await b.service.status(carol.userId)).verified).toBe(true);
    expect((await b.service.status(dave.userId)).verified).toBe(false);
  });

  it("migrates the old per-device verified flag once, only when that key is an active device of the chain", async () => {
    const { bob, server, a } = await world();
    const dev = bob.devices[0]!;
    await a.identityStore.saveRemoteIdentity({
      peerUserId: protocolAddressId(bob.userId, dev.deviceId),
      peerDeviceId: dev.deviceId,
      identityKeyPublic: dev.identityKey,
      safetyNumber: "",
      verified: true,
      keyChanged: false,
      lastSeenKeyFingerprint: "",
    });
    await a.directory.state(bob.userId);
    expect(await a.service.migrateLegacy(bob.userId)).toBe(true);
    expect((await a.service.status(bob.userId)).verified).toBe(true);
    expect((await a.trustStore.get(bob.userId))!.legacyChecked).toBe(true);

    // A verified key that is NOT in the chain (old reinstall) migrates nothing.
    const carol = await fakeAccount(1);
    server.add(carol);
    await a.identityStore.saveRemoteIdentity({
      peerUserId: carol.userId,
      peerDeviceId: carol.devices[0]!.deviceId,
      identityKeyPublic: new Uint8Array(33).fill(5),
      safetyNumber: "",
      verified: true,
      keyChanged: false,
      lastSeenKeyFingerprint: "",
    });
    await a.directory.state(carol.userId);
    expect(await a.service.migrateLegacy(carol.userId)).toBe(false);
    expect((await a.service.status(carol.userId)).verified).toBe(false);
    expect((await a.trustStore.get(carol.userId))!.legacyChecked).toBe(true);
    expect(await a.service.migrateLegacy(carol.userId)).toBe(false); // once
  });

  it("legacy migration waits for the USK on a device that does not have it yet", async () => {
    const me = await fakeAccount(1);
    const bob = await fakeAccount(1);
    const server = fakeListServer(me, bob);
    const p = await phone(me, me.devices[0]!.deviceId, server, { withUsk: false });
    const dev = bob.devices[0]!;
    await p.identityStore.saveRemoteIdentity({
      peerUserId: protocolAddressId(bob.userId, dev.deviceId),
      peerDeviceId: dev.deviceId,
      identityKeyPublic: dev.identityKey,
      safetyNumber: "",
      verified: true,
      keyChanged: false,
      lastSeenKeyFingerprint: "",
    });
    await p.directory.state(bob.userId);
    expect(await p.service.migrateLegacy(bob.userId)).toBe(false);
    expect((await p.trustStore.get(bob.userId))!.legacyChecked).toBe(false);
  });

  it("a newly linked device asks for the cross-signatures and gets them; a request from another account is ignored", async () => {
    const { me, bob, a, b } = await world();
    await a.service.markVerified(bob.userId);
    a.sent.length = 0;
    expect(await b.service.requestSync()).toBe(1);
    expect(b.sent).toHaveLength(1);
    expect(JSON.parse(b.sent[0]!.plaintext)).toEqual({ t: CONTACT_SYNC_REQUEST_TYPE });
    expect(b.sent[0]!.recipientDeviceId).toBe(a.deviceId);
    expect(await deliver(a, b, me.userId, b.sent[0]!)).toBe(true);
    expect(a.sent.map((m) => m.recipientDeviceId)).toEqual([b.deviceId]);
    await deliver(b, a, me.userId, a.sent[0]!);
    expect((await b.service.status(bob.userId)).verified).toBe(true);

    a.sent.length = 0;
    await a.service.handleControl(JSON.stringify({ t: CONTACT_SYNC_REQUEST_TYPE }), { senderUserId: bob.userId, senderDeviceId: bob.devices[0]!.deviceId, channel: "direct" });
    expect(a.sent).toHaveLength(0);
  });

  it("reports devices released by acknowledging / turning strict off, and nothing when nothing changed", async () => {
    const me = await fakeAccount(1);
    const bob = await fakeAccount(1);
    const server = fakeListServer(me, bob);
    const released: { userId: string; deviceIds: string[] }[] = [];
    const a = await phone(me, me.devices[0]!.deviceId, server, { released });
    await a.service.setStrict(bob.userId, true);
    expect(released).toEqual([]);
    const d2 = bob.addDevice();
    expect((await a.service.status(bob.userId)).withheldCount).toBe(1);
    await a.service.acknowledge(bob.userId);
    expect(released).toEqual([{ userId: bob.userId, deviceIds: [d2.deviceId] }]);
    await a.service.acknowledge(bob.userId);
    expect(released).toHaveLength(1);
    const d3 = bob.addDevice();
    await a.service.setStrict(bob.userId, false);
    expect(released.at(-1)).toEqual({ userId: bob.userId, deviceIds: [d3.deviceId] });
  });
});
