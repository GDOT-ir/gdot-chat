/**
 * Phase 2 round 8: removing a device with the recovery code replaces the USK (user signing key).
 * Against the in-process FakeIdentityServer (which runs the real list validator): the new USK is
 * MIK-certified, every remaining name is re-sealed under it, this phone stores it, our other
 * devices adopt it only when it matches the verified list, a stale device never hands out or
 * seals with its old USK, and contact cross-signatures are re-signed. Fresh accounts per test.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/api/api-client";
import { bytesToBase64 } from "@/lib/crypto/encoding";
import { ensureSignalInitialized } from "@/lib/crypto/init-signal";
import { revealUskSeed } from "@/lib/identity/account-setup";
import { CONTACT_SYNC_REQUEST_TYPE, CONTACT_VERIFIED_TYPE, ContactTrustService } from "@/lib/identity/contact-trust-service";
import { MemoryDeviceListStore } from "@/lib/identity/device-list-store";
import { IdentityAlertStore } from "@/lib/identity/identity-alerts";
import { PeerDirectory } from "@/lib/identity/peer-directory";
import { afterUskAdopted } from "@/lib/identity/usk-rotation";
import { MemoryContactTrustStore } from "@/lib/identity/contact-trust-store";
import { checkContactSig, signContact } from "@/lib/identity/contact-verification";
import { DeviceLinkService } from "@/lib/identity/device-link-service";
import { buildDeviceList, deriveDeviceListState, dskRenameDevice, mikRemoveDevices, mikRevokeDevice, mikRotateUsk, openDeviceName, resealDeviceNames, sealDeviceName, signListWithDsk } from "@/lib/identity/device-list";
import { approveLinkWithMik, DeviceLinkError, inspectLink, renameDevice, revokeDeviceWithMik, rotateUskWithRecoveryCode, type UskRotatedEvent } from "@/lib/identity/device-linking";
import { listSigMessage } from "@/lib/identity/hash";
import { withMik } from "@/lib/identity/mik";
import { OwnDeviceControl, USK_REQUEST_TYPE, USK_SHARE_TYPE, USK_UPDATE_TYPE } from "@/lib/identity/own-device-control";
import { ed25519PublicFromSeed } from "@/lib/identity/signatures";
import { certifyUsk, checkUskCert, generateUsk, holdsCurrentUsk } from "@/lib/identity/usk";
import { validateTransition } from "@/lib/identity/transition";
import type { ControlPlaintextContext } from "@/lib/session/group-sender-key-service";
import { FakeIdentityServer } from "@/lib/test/fake-identity-server";
import { finish, newLink, registered, secondActive } from "@/lib/test/link-fixtures";

beforeAll(async () => {
  await ensureSignalInitialized();
});

type Sent = { recipientUserId: string; recipientDeviceId: string; plaintext: string };
type Phone = Awaited<ReturnType<typeof registered>>;

function control(server: FakeIdentityServer, p: Phone, extra: { onUskAdopted?: (e: { oldUskPublic: Uint8Array | null }) => unknown } = {}) {
  const sent: Sent[] = [];
  const onUskReceived = vi.fn();
  const ctl = new OwnDeviceControl({
    ownIdentityStore: p.stores.ownIdentityStore,
    hardwareKeys: p.hardwareKeys,
    accountsApi: server.accountsApi,
    distribute: async (m) => void sent.push(m),
    onUskReceived,
    onUskAdopted: extra.onUskAdopted as never,
  });
  return { ctl, sent, onUskReceived };
}

const ctxOf = (p: Phone): ControlPlaintextContext => ({ senderUserId: p.id.own.userId, senderDeviceId: p.id.own.deviceId, channel: "direct" });

/** Account with three ACTIVE devices A, B, C, each holding the USK. */
async function threeDevices() {
  const server = new FakeIdentityServer();
  const a = await registered(server);
  const b = await secondActive(server, a);
  const c = await secondActive(server, a);
  return { server, a, b, c };
}

function removeDeps(server: FakeIdentityServer, p: Phone, onUskRotated?: (e: UskRotatedEvent) => Promise<unknown>) {
  return { ...p.approver, submit: server.accountsApi, ownIdentityStore: p.stores.ownIdentityStore, onUskRotated };
}

async function seedOf(p: Phone) {
  return revealUskSeed(p.hardwareKeys, (await p.stores.ownIdentityStore.get())!);
}

describe("resealDeviceNames", () => {
  it("re-seals readable names under the new seed and clears unreadable ones", () => {
    const oldSeed = generateUsk().seed;
    const fresh = generateUsk().seed;
    const ids = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    const devs = [
      { encName: sealDeviceName(oldSeed, ids[0]!, "phone") },
      { encName: sealDeviceName(generateUsk().seed, ids[1]!, "foreign") },
      { encName: new Uint8Array(0) },
    ].map((x, i) => ({ deviceId: ids[i]!, encName: x.encName }) as never);
    const out = resealDeviceNames(devs, oldSeed, fresh) as unknown as { deviceId: string; encName: Uint8Array }[];
    expect(openDeviceName(fresh, ids[0]!, out[0]!.encName)).toBe("phone");
    expect(openDeviceName(oldSeed, ids[0]!, out[0]!.encName)).toBeNull();
    expect(out[1]!.encName.length).toBe(0);
    expect(out[2]!.encName.length).toBe(0);
    // Without the old seed nothing can be carried over.
    expect((resealDeviceNames(devs, null, fresh) as unknown as { encName: Uint8Array }[]).every((d) => d.encName.length === 0)).toBe(true);
  });
});

describe("revokeDeviceWithMik replaces the USK (round 8)", () => {
  it("new MIK-certified USK, names re-sealed, stored on this phone; the removed device's copy opens nothing", async () => {
    const { server, a, b, c } = await threeDevices();
    const oldPub = a.id.own.uskPublic;
    const oldSeedC = await seedOf(c);
    const events: UskRotatedEvent[] = [];
    await revokeDeviceWithMik(removeDeps(server, a, async (e) => void events.push(e)), c.id.own.deviceId, { entropy: a.id.recoveryEntropy });

    const chain = server.chain(a.id.own.userId);
    const last = chain.at(-1)!.list;
    expect(last.devices.map((d) => d.deviceId).sort()).toEqual([a.id.own.deviceId, b.id.own.deviceId].sort());
    expect(last.removed).toEqual([{ deviceId: c.id.own.deviceId, reason: "REVOKE" }]);
    expect(last.uskPublic).not.toEqual(oldPub);
    expect(checkUskCert(last.mikPublic, last.accountId, last.uskPublic, last.uskCertSig)).toBe(true);
    expect(validateTransition(chain.at(-2)!, chain.at(-1)!).ok).toBe(true);

    const ownA = (await a.stores.ownIdentityStore.get())!;
    expect(ownA.uskPublic).toEqual(last.uskPublic);
    expect(holdsCurrentUsk(ownA, last)).toBe(true);
    const newSeed = await seedOf(a);
    expect(ed25519PublicFromSeed(newSeed)).toEqual(last.uskPublic);
    for (const d of last.devices) {
      expect(openDeviceName(newSeed, d.deviceId, d.encName)).not.toBeNull();
      expect(openDeviceName(oldSeedC, d.deviceId, d.encName)).toBeNull();
    }
    expect(events).toEqual([{ oldUskPublic: oldPub, newUskPublic: last.uskPublic, listVersion: last.version }]);
  });

  it("a failing follow-up never undoes the removal; a wrong code or a refused submit changes nothing", async () => {
    const { server, a, c } = await threeDevices();
    const before = (await a.stores.ownIdentityStore.get())!;
    await expect(revokeDeviceWithMik(removeDeps(server, a), c.id.own.deviceId, { entropy: crypto.getRandomValues(new Uint8Array(32)) })).rejects.toThrow();
    const refused = { ...removeDeps(server, a), submit: { submitDeviceList: async () => Promise.reject(new Error("409 conflict")) } };
    await expect(revokeDeviceWithMik(refused, c.id.own.deviceId, { entropy: a.id.recoveryEntropy })).rejects.toThrow(/409/);
    expect((await a.stores.ownIdentityStore.get())!.uskPublic).toEqual(before.uskPublic);
    expect(server.chain(a.id.own.userId).at(-1)!.list.uskPublic).toEqual(before.uskPublic);

    await revokeDeviceWithMik(removeDeps(server, a, async () => Promise.reject(new Error("offline"))), c.id.own.deviceId, { entropy: a.id.recoveryEntropy });
    const last = server.chain(a.id.own.userId).at(-1)!.list;
    expect(last.devices.some((d) => d.deviceId === c.id.own.deviceId)).toBe(false);
    expect((await a.stores.ownIdentityStore.get())!.uskPublic).toEqual(last.uskPublic);
  });

  it("removing from a device whose USK is already stale still rotates, but clears names it cannot read", async () => {
    const { server, a, b, c } = await threeDevices();
    await revokeDeviceWithMik(removeDeps(server, a), c.id.own.deviceId, { entropy: a.id.recoveryEntropy });
    const d = await secondActive(server, a);
    // B never got the new USK and removes D with the code.
    await revokeDeviceWithMik(removeDeps(server, b), d.id.own.deviceId, { entropy: a.id.recoveryEntropy });
    const last = server.chain(a.id.own.userId).at(-1)!.list;
    expect(last.devices.every((x) => x.encName.length === 0)).toBe(true);
    expect((await b.stores.ownIdentityStore.get())!.uskPublic).toEqual(last.uskPublic);
  });

  it("the validator refuses a rotation that copies a name sealed under the old USK", async () => {
    const { server, a, c } = await threeDevices();
    const chain = server.chain(a.id.own.userId);
    const prev = chain.at(-1)!;
    const bad = await withMik(a.id.recoveryEntropy, "", (mik) =>
      mikRevokeDevice({ mik, prev, deviceId: c.id.own.deviceId, issuedAt: Date.now(), rotateUsk: { newUsk: generateUsk(), oldSeed: null } }),
    );
    // Cleared names are fine…
    expect(validateTransition(prev, bad.signed).ok).toBe(true);
    // …copying the old ciphertext is not (the server's C# validator runs the same shared vectors).
    const res = await withMik(a.id.recoveryEntropy, "", (mik) => {
      const newUsk = generateUsk();
      const account = { accountId: prev.list.accountId, mikPublic: prev.list.mikPublic, uskPublic: newUsk.publicKey, uskCertSig: certifyUsk(mik, prev.list.accountId, newUsk.publicKey) };
      return validateTransition(prev, mikRemoveDevices({ mik, prev, deviceIds: [c.id.own.deviceId], issuedAt: Date.now(), account }).signed);
    });
    expect(res).toMatchObject({ ok: false, code: "USK_ROTATION_NAMES_NOT_RESEALED" });
  });
});

describe("standalone USK rotation (P2-06)", () => {
  it("mikRotateUsk keeps all devices and policy, removes nothing, certifies a new USK, and re-seals all names", async () => {
    const { server, a, b, c } = await threeDevices();
    const chain = server.chain(a.id.own.userId);
    const prev = chain.at(-1)!;
    const oldSeed = await seedOf(a);
    const newUsk = generateUsk();
    const rotated = await withMik(a.id.recoveryEntropy, "", (mik) =>
      mikRotateUsk({ mik, prev, issuedAt: prev.list.issuedAt + 10, rotateUsk: { newUsk, oldSeed } }),
    );
    expect(rotated.signed.list.removed).toEqual([]);
    expect(rotated.signed.list.devices.map((d) => d.deviceId).sort()).toEqual(prev.list.devices.map((d) => d.deviceId).sort());
    expect(rotated.signed.list.policy).toEqual(prev.list.policy);
    expect(rotated.signed.list.uskPublic).toEqual(newUsk.publicKey);
    expect(rotated.signed.list.uskPublic).not.toEqual(prev.list.uskPublic);
    expect(validateTransition(prev, rotated.signed).ok).toBe(true);
    const derived = deriveDeviceListState([...chain, rotated.signed], { now: () => rotated.signed.list.issuedAt, pinnedMik: prev.list.mikPublic });
    expect(derived.ok).toBe(true);
    for (const d of rotated.signed.list.devices) {
      const oldEntry = prev.list.devices.find((x) => x.deviceId === d.deviceId)!;
      expect(d.encName).not.toEqual(oldEntry.encName);
      expect(openDeviceName(newUsk.seed, d.deviceId, d.encName)).toBe(openDeviceName(oldSeed, d.deviceId, oldEntry.encName));
      expect(openDeviceName(oldSeed, d.deviceId, d.encName)).toBeNull();
    }
    // Rejects reusing the current USK.
    await expect(
      withMik(a.id.recoveryEntropy, "", (mik) =>
        mikRotateUsk({ mik, prev, issuedAt: prev.list.issuedAt + 20, rotateUsk: { newUsk: { seed: oldSeed, publicKey: prev.list.uskPublic }, oldSeed } }),
      ),
    ).rejects.toThrow(/differ/);
    // Keep refs used cleanly.
    expect(b.id.own.deviceId).not.toBe(c.id.own.deviceId);
  });

  it("validator rejects standalone USK rotation signed by DSK or DSK2, bad uskCertSig, or un-resealed names", async () => {
    const { server, a, b } = await threeDevices();
    const prev = server.chain(a.id.own.userId).at(-1)!;
    const oldSeed = await seedOf(a);
    const newUsk = generateUsk();
    const resealed = resealDeviceNames(prev.list.devices, oldSeed, newUsk.seed);
    const cert = await withMik(a.id.recoveryEntropy, "", (mik) => certifyUsk(mik, prev.list.accountId, newUsk.publicKey));
    const body = buildDeviceList({
      prev,
      account: { accountId: prev.list.accountId, mikPublic: prev.list.mikPublic, uskPublic: newUsk.publicKey, uskCertSig: cert },
      devices: resealed,
      removed: [],
      issuedAt: prev.list.issuedAt + 10,
    });

    // Single DSK signer rejected.
    const dskSigned = await signListWithDsk(a.hardwareKeys, a.id.own.deviceId, body, a.id.own.dskAlias);
    expect(validateTransition(prev, dskSigned.signed)).toMatchObject({ ok: false, code: "USK_CHANGE_NEEDS_MIK" });

    // Two-device co-signer (DSK2) rejected.
    const pairs = [
      { id: a.id.own.deviceId, sig: await a.hardwareKeys.sign(a.id.own.dskAlias, listSigMessage(body.body)) },
      { id: b.id.own.deviceId, sig: await b.hardwareKeys.sign(b.id.own.dskAlias, listSigMessage(body.body)) },
    ].sort((x, y) => (x.id < y.id ? -1 : 1));
    const dsk2Signed = { body: body.body, list: body.list, signer: { kind: "DSK2" as const, deviceIdA: pairs[0]!.id, deviceIdB: pairs[1]!.id }, sigs: [pairs[0]!.sig, pairs[1]!.sig] };
    expect(validateTransition(prev, dsk2Signed)).toMatchObject({ ok: false, code: "USK_CHANGE_NEEDS_MIK" });

    // Bad uskCertSig rejected even when MIK-signed.
    const badCert = cert.slice();
    badCert[0]! ^= 0xff;
    const badCertList = await withMik(a.id.recoveryEntropy, "", (mik) => {
      const b2 = buildDeviceList({
        prev,
        account: { accountId: prev.list.accountId, mikPublic: prev.list.mikPublic, uskPublic: newUsk.publicKey, uskCertSig: badCert },
        devices: resealed,
        removed: [],
        issuedAt: prev.list.issuedAt + 10,
      });
      return { body: b2.body, list: b2.list, signer: { kind: "MIK" as const }, sigs: [mik.sign(listSigMessage(b2.body))] };
    });
    expect(validateTransition(prev, badCertList)).toMatchObject({ ok: false, code: "BAD_CERT" });

    // Un-resealed device names rejected even when MIK-signed.
    const unresealedList = await withMik(a.id.recoveryEntropy, "", (mik) => {
      const b3 = buildDeviceList({
        prev,
        account: { accountId: prev.list.accountId, mikPublic: prev.list.mikPublic, uskPublic: newUsk.publicKey, uskCertSig: cert },
        devices: prev.list.devices,
        removed: [],
        issuedAt: prev.list.issuedAt + 10,
      });
      return { body: b3.body, list: b3.list, signer: { kind: "MIK" as const }, sigs: [mik.sign(listSigMessage(b3.body))] };
    });
    expect(validateTransition(prev, unresealedList)).toMatchObject({ ok: false, code: "USK_ROTATION_NAMES_NOT_RESEALED" });
  });

  it("rotateUskWithRecoveryCode submits, wraps & saves new USK, triggers onUskRotated, and zeroizes key material", async () => {
    const { server, a, b, c } = await threeDevices();
    const oldPub = a.id.own.uskPublic;
    const oldSeed = await seedOf(a);
    const events: UskRotatedEvent[] = [];
    const realWrap = a.hardwareKeys.wrap.bind(a.hardwareKeys);
    let wrappedSeedCopy: Uint8Array | null = null;
    const wrapSpy = vi.spyOn(a.hardwareKeys, "wrap").mockImplementationOnce(async (alias, seed, aad) => {
      wrappedSeedCopy = seed;
      return realWrap(alias, seed, aad);
    });

    await rotateUskWithRecoveryCode(removeDeps(server, a, async (e) => void events.push(e)), { entropy: a.id.recoveryEntropy });

    const last = server.chain(a.id.own.userId).at(-1)!.list;
    expect(last.devices.map((d) => d.deviceId).sort()).toEqual([a.id.own.deviceId, b.id.own.deviceId, c.id.own.deviceId].sort());
    expect(last.removed).toEqual([]);
    expect(last.uskPublic).not.toEqual(oldPub);
    expect(checkUskCert(last.mikPublic, last.accountId, last.uskPublic, last.uskCertSig)).toBe(true);
    const ownA = (await a.stores.ownIdentityStore.get())!;
    expect(ownA.uskPublic).toEqual(last.uskPublic);
    expect(holdsCurrentUsk(ownA, last)).toBe(true);
    const newSeed = await seedOf(a);
    for (const d of last.devices) {
      expect(openDeviceName(newSeed, d.deviceId, d.encName)).not.toBeNull();
      expect(openDeviceName(oldSeed, d.deviceId, d.encName)).toBeNull();
    }
    expect(events).toEqual([{ oldUskPublic: oldPub, newUskPublic: last.uskPublic, listVersion: last.version }]);
    // newUsk.seed passed to hardwareKeys.wrap must be zeroized in finally.
    expect(wrappedSeedCopy).not.toBeNull();
    expect(wrappedSeedCopy!.every((byte) => byte === 0)).toBe(true);
    wrapSpy.mockRestore();
  });

  it("rotateUskWithRecoveryCode works from a stale phone (clears unreadable names, oldUskPublic is null) and tolerates failing callbacks", async () => {
    const { server, a, b, c } = await threeDevices();
    await revokeDeviceWithMik(removeDeps(server, a), c.id.own.deviceId, { entropy: a.id.recoveryEntropy });
    const events: UskRotatedEvent[] = [];
    // B still holds the pre-rotation USK; wrong code or refused submit changes nothing first.
    const beforeB = (await b.stores.ownIdentityStore.get())!;
    await expect(rotateUskWithRecoveryCode(removeDeps(server, b), { entropy: crypto.getRandomValues(new Uint8Array(32)) })).rejects.toThrow();
    const refused = { ...removeDeps(server, b), submit: { submitDeviceList: async () => Promise.reject(new Error("409 conflict")) } };
    await expect(rotateUskWithRecoveryCode(refused, { entropy: a.id.recoveryEntropy })).rejects.toThrow(/409/);
    expect((await b.stores.ownIdentityStore.get())!.uskPublic).toEqual(beforeB.uskPublic);

    await rotateUskWithRecoveryCode(
      removeDeps(server, b, async (e) => {
        events.push(e);
        throw new Error("offline");
      }),
      { entropy: a.id.recoveryEntropy },
    );
    const last = server.chain(a.id.own.userId).at(-1)!.list;
    expect(last.removed).toEqual([]);
    expect(last.devices.every((x) => x.encName.length === 0)).toBe(true);
    expect((await b.stores.ownIdentityStore.get())!.uskPublic).toEqual(last.uskPublic);
    expect(events).toEqual([{ oldUskPublic: null, newUskPublic: last.uskPublic, listVersion: last.version }]);
  });
});

describe("own devices converge on the new USK", () => {
  it("A pushes usk_update to B only (not the removed C); B adopts it, re-signs via onUskAdopted", async () => {
    const { server, a, b, c } = await threeDevices();
    const ca = control(server, a);
    const adopted: (Uint8Array | null)[] = [];
    const cb = control(server, b, { onUskAdopted: (e) => void adopted.push(e.oldUskPublic) });
    const oldPub = a.id.own.uskPublic;
    await revokeDeviceWithMik(removeDeps(server, a), c.id.own.deviceId, { entropy: a.id.recoveryEntropy });

    expect(await ca.ctl.pushUskUpdate()).toBe(1);
    expect(ca.sent.map((m) => m.recipientDeviceId)).toEqual([b.id.own.deviceId]);
    expect(JSON.parse(ca.sent[0]!.plaintext).t).toBe(USK_UPDATE_TYPE);
    expect(await cb.ctl.handle(ca.sent[0]!.plaintext, ctxOf(a))).toBe(true);
    const last = server.chain(a.id.own.userId).at(-1)!.list;
    const ownB = (await b.stores.ownIdentityStore.get())!;
    expect(ownB.uskPublic).toEqual(last.uskPublic);
    expect(ed25519PublicFromSeed(await seedOf(b))).toEqual(last.uskPublic);
    expect(adopted).toEqual([oldPub]);
    expect(cb.onUskReceived).toHaveBeenCalledTimes(1);
    // Already current: a replay is ignored, nothing more to ask.
    await cb.ctl.handle(ca.sent[0]!.plaintext, ctxOf(a));
    expect(cb.onUskReceived).toHaveBeenCalledTimes(1);
    expect(await cb.ctl.requestUskIfMissing()).toBe(0);
  });

  it("an offline device (missed the push) sees it is stale, asks, and gets the new USK", async () => {
    const { server, a, b, c } = await threeDevices();
    const ca = control(server, a);
    const cb = control(server, b);
    await revokeDeviceWithMik(removeDeps(server, a), c.id.own.deviceId, { entropy: a.id.recoveryEntropy });
    expect(await cb.ctl.requestUskIfMissing()).toBe(1);
    expect(cb.sent).toEqual([{ recipientUserId: a.id.own.userId, recipientDeviceId: a.id.own.deviceId, plaintext: JSON.stringify({ t: USK_REQUEST_TYPE }) }]);
    await ca.ctl.handle(cb.sent[0]!.plaintext, ctxOf(b));
    expect(JSON.parse(ca.sent[0]!.plaintext).t).toBe(USK_SHARE_TYPE);
    await cb.ctl.handle(ca.sent[0]!.plaintext, ctxOf(a));
    expect((await b.stores.ownIdentityStore.get())!.uskPublic).toEqual(server.chain(a.id.own.userId).at(-1)!.list.uskPublic);
  });

  it("refuses the old USK, a forged seed, and a seed sent by the removed device", async () => {
    const { server, a, b, c } = await threeDevices();
    const cb = control(server, b);
    const oldSeed = await seedOf(a);
    await revokeDeviceWithMik(removeDeps(server, a), c.id.own.deviceId, { entropy: a.id.recoveryEntropy });
    const newSeed = await seedOf(a);
    const before = (await b.stores.ownIdentityStore.get())!;
    const msg = (seed: Uint8Array, t = USK_UPDATE_TYPE) => JSON.stringify({ t, uskSeedBase64: bytesToBase64(seed), listVersion: 99 });
    await cb.ctl.handle(msg(oldSeed), ctxOf(a));
    await cb.ctl.handle(msg(crypto.getRandomValues(new Uint8Array(32))), ctxOf(a));
    await cb.ctl.handle(msg(newSeed), ctxOf(c)); // C is no longer in the list
    await cb.ctl.handle(msg(newSeed), { ...ctxOf(a), channel: "group" as ControlPlaintextContext["channel"] });
    await cb.ctl.handle(msg(newSeed), { ...ctxOf(a), senderUserId: crypto.randomUUID() });
    expect((await b.stores.ownIdentityStore.get())!.uskPublic).toEqual(before.uskPublic);
    expect(cb.onUskReceived).not.toHaveBeenCalled();
  });

  it("a stale device never hands out its old USK, and never seals a new device's name with it", async () => {
    const { server, a, b, c } = await threeDevices();
    await revokeDeviceWithMik(removeDeps(server, a), c.id.own.deviceId, { entropy: a.id.recoveryEntropy });
    const d = await secondActive(server, a);
    const cb = control(server, b);
    await cb.ctl.handle(JSON.stringify({ t: USK_REQUEST_TYPE }), ctxOf(d));
    expect(cb.sent).toHaveLength(0);
    expect(await cb.ctl.pushUskUpdate()).toBe(0);

    // B (stale) approves a new phone with the code: no USK in the approval, no name sealed with the old key.
    const e = await newLink(server);
    const ownB = (await b.stores.ownIdentityStore.get())!;
    await approveLinkWithMik({ ...b.approver, own: ownB }, await inspectLink(server.linkSessionsApi, e.started.qr), { entropy: a.id.recoveryEntropy }, "Tablet");
    const { done } = await finish(server, e);
    expect(done.own.uskPrivateWrapped.length).toBe(0);
    const entry = server.chain(a.id.own.userId).at(-1)!.list.devices.find((x) => x.deviceId === e.started.device.deviceId)!;
    expect(entry.encName.length).toBe(0);
  });
});

describe("contact cross-signatures after a USK change", () => {
  it("re-signs every cross-signature made with the old key, keeps its time, skips foreign ones", async () => {
    const { server, a, c } = await threeDevices();
    const trustStore = new MemoryContactTrustStore();
    const svc = new ContactTrustService({
      directory: {} as never,
      trustStore,
      ownIdentityStore: a.stores.ownIdentityStore,
      hardwareKeys: a.hardwareKeys,
      alerts: {} as never,
    });
    const own = a.id.own;
    const oldSeed = await seedOf(a);
    const peers = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    const mik = () => crypto.getRandomValues(new Uint8Array(32));
    const base = { pinnedAt: 1, ackVersion: 1, strict: false, mikChangedTo: null, legacyChecked: true };
    const m0 = mik(), m1 = mik(), m2 = mik();
    await trustStore.save({ ...base, userId: peers[0]!, mikPublic: m0, crossSig: signContact(oldSeed, own.userId, peers[0]!, m0, 111), crossSignedAt: 111 });
    await trustStore.save({ ...base, userId: peers[1]!, mikPublic: m1, crossSig: signContact(generateUsk().seed, own.userId, peers[1]!, m1, 222), crossSignedAt: 222 });
    await trustStore.save({ ...base, userId: peers[2]!, mikPublic: m2, crossSig: null, crossSignedAt: null });

    await revokeDeviceWithMik(removeDeps(server, a), c.id.own.deviceId, { entropy: a.id.recoveryEntropy });
    const fresh = (await a.stores.ownIdentityStore.get())!;
    expect(svc.isVerified(await trustStore.get(peers[0]!), fresh)).toBe(false);
    expect(await svc.resignAfterUskRotation(own.uskPublic)).toBe(1);
    const t0 = (await trustStore.get(peers[0]!))!;
    expect(t0.crossSignedAt).toBe(111);
    expect(svc.isVerified(t0, fresh)).toBe(true);
    expect(checkContactSig(own.uskPublic, own.userId, peers[0]!, m0, 111, t0.crossSig!)).toBe(false);
    expect(svc.isVerified(await trustStore.get(peers[1]!), fresh)).toBe(false);
    expect((await trustStore.get(peers[2]!))!.crossSig).toBeNull();
    // Idempotent / no-op cases.
    expect(await svc.resignAfterUskRotation(own.uskPublic)).toBe(0);
    expect(await svc.resignAfterUskRotation(null)).toBe(0);
    expect(await svc.resignAfterUskRotation(fresh.uskPublic)).toBe(0);
  });

  it("P2-11: contact verified on a stale device is rejected under USK_old, then auto-broadcast and accepted after USK_new adoption", async () => {
    const { server, a, b, c } = await threeDevices();
    const bob = await registered(server);
    const bobUserId = bob.id.own.userId;

    const makeTrust = (p: Phone) => {
      const trustStore = new MemoryContactTrustStore();
      const alerts = new IdentityAlertStore();
      const directory = new PeerDirectory({
        accountsApi: server.accountsApi,
        deviceListStore: new MemoryDeviceListStore(),
        trustStore,
        ownIdentityStore: p.stores.ownIdentityStore,
        alerts,
        maxAgeMs: 0,
      });
      const sent: Sent[] = [];
      const svc = new ContactTrustService({
        directory,
        trustStore,
        ownIdentityStore: p.stores.ownIdentityStore,
        hardwareKeys: p.hardwareKeys,
        alerts,
        distribute: async (m) => void sent.push(m),
      });
      return { svc, sent, trustStore };
    };

    const trustA = makeTrust(a);
    const trustB = makeTrust(b);
    const ctlA = control(server, a);
    const ctlB = control(server, b, { onUskAdopted: afterUskAdopted(trustB.svc) });

    // Phone A rotates USK by removing C; Phone B has NOT received USK_new yet (B is stale).
    const oldUskPub = a.id.own.uskPublic;
    await revokeDeviceWithMik(removeDeps(server, a), c.id.own.deviceId, { entropy: a.id.recoveryEntropy });
    expect((await a.stores.ownIdentityStore.get())!.uskPublic).not.toEqual(oldUskPub);
    expect((await b.stores.ownIdentityStore.get())!.uskPublic).toEqual(oldUskPub);

    // While stale, Phone B verifies Bob -> B marks Bob locally under USK_old and broadcasts to A.
    await trustB.svc.markVerified(bobUserId);
    expect((await trustB.svc.status(bobUserId)).verified).toBe(true);
    const staleBroadcasts = trustB.sent.splice(0);
    expect(staleBroadcasts.some((m) => m.recipientDeviceId === a.id.own.deviceId && JSON.parse(m.plaintext).t === CONTACT_VERIFIED_TYPE)).toBe(true);

    // Phone A strictly rejects the USK_old cross-signature (security invariant preserved).
    for (const m of staleBroadcasts) {
      if (m.recipientDeviceId === a.id.own.deviceId) {
        expect(await trustA.svc.handleControl(m.plaintext, ctxOf(b))).toBe(true);
      }
    }
    expect((await trustA.svc.status(bobUserId)).verified).toBe(false);

    // Now Phone A pushes USK_new to Phone B; B adopts it and afterUskAdopted runs automatically.
    expect(await ctlA.ctl.pushUskUpdate()).toBe(1);
    const uskUpdate = ctlA.sent.find((m) => m.recipientDeviceId === b.id.own.deviceId)!;
    expect(await ctlB.ctl.handle(uskUpdate.plaintext, ctxOf(a))).toBe(true);

    // B re-signed Bob under USK_new, broadcast CONTACT_VERIFIED_TYPE to A, and also requested sync.
    const types = trustB.sent.filter((m) => m.recipientDeviceId === a.id.own.deviceId).map((m) => JSON.parse(m.plaintext).t);
    expect(types).toContain(CONTACT_VERIFIED_TYPE);
    expect(types).toContain(CONTACT_SYNC_REQUEST_TYPE);

    // Deliver B's post-adoption messages to A -> A accepts the USK_new cross-signature!
    for (const m of trustB.sent) {
      if (m.recipientDeviceId === a.id.own.deviceId) {
        await trustA.svc.handleControl(m.plaintext, ctxOf(b));
      }
    }
    expect((await trustB.svc.status(bobUserId)).verified).toBe(true);
    expect((await trustA.svc.status(bobUserId)).verified).toBe(true);
  });

  it("resignAfterUskRotation without broadcast option does not send messages", async () => {
    const { server, a, c } = await threeDevices();
    const bob = await registered(server);
    const trustStore = new MemoryContactTrustStore();
    const alerts = new IdentityAlertStore();
    const directory = new PeerDirectory({
      accountsApi: server.accountsApi,
      deviceListStore: new MemoryDeviceListStore(),
      trustStore,
      ownIdentityStore: a.stores.ownIdentityStore,
      alerts,
      maxAgeMs: 0,
    });
    const sent: Sent[] = [];
    const svc = new ContactTrustService({
      directory,
      trustStore,
      ownIdentityStore: a.stores.ownIdentityStore,
      hardwareKeys: a.hardwareKeys,
      alerts,
      distribute: async (m) => void sent.push(m),
    });
    const oldPub = a.id.own.uskPublic;
    await svc.markVerified(bob.id.own.userId);
    sent.length = 0;

    await revokeDeviceWithMik(removeDeps(server, a), c.id.own.deviceId, { entropy: a.id.recoveryEntropy });
    expect(await svc.resignAfterUskRotation(oldPub)).toBe(1);
    expect(sent).toHaveLength(0);
  });
});

describe("DSK-signed device renaming (P2-08)", () => {
  it("dskRenameDevice produces a valid DSK-signed transition that updates only the target encName", async () => {
    const { server, a, b } = await threeDevices();
    const chainBefore = server.chain(a.id.own.userId);
    const prev = chainBefore.at(-1)!;
    const seed = await seedOf(a);
    const encName = sealDeviceName(seed, b.id.own.deviceId, "Work Phone");

    const next = await dskRenameDevice({
      hardwareKeys: a.hardwareKeys,
      prev,
      signerDeviceId: a.id.own.deviceId,
      targetDeviceId: b.id.own.deviceId,
      encName,
      issuedAt: prev.list.issuedAt + 10,
      alias: a.id.own.dskAlias,
    });

    expect(validateTransition(prev, next.signed)).toEqual({ ok: true });
    const derived = deriveDeviceListState([...chainBefore, next.signed], {
      now: () => prev.list.issuedAt + 10,
      pinnedMik: a.id.own.mikPublic,
    });
    expect(derived.ok).toBe(true);
    expect(next.signed.list.removed).toEqual([]);
    expect(next.signed.list.uskPublic).toEqual(prev.list.uskPublic);

    const updatedB = next.signed.list.devices.find((d) => d.deviceId === b.id.own.deviceId)!;
    const unchangedA = next.signed.list.devices.find((d) => d.deviceId === a.id.own.deviceId)!;
    const prevA = prev.list.devices.find((d) => d.deviceId === a.id.own.deviceId)!;
    expect(openDeviceName(seed, b.id.own.deviceId, updatedB.encName)).toBe("Work Phone");
    expect(unchangedA.encName).toEqual(prevA.encName);

    await expect(
      dskRenameDevice({
        hardwareKeys: a.hardwareKeys,
        prev,
        signerDeviceId: a.id.own.deviceId,
        targetDeviceId: crypto.randomUUID(),
        encName,
        issuedAt: prev.list.issuedAt + 10,
        alias: a.id.own.dskAlias,
      }),
    ).rejects.toThrow(/not in the list/);
  });

  it("renameDevice submits, saves locally, zeroizes the USK seed, and restores names cleared by a stale-USK rotation", async () => {
    const { server, a, b, c } = await threeDevices();
    // A rotates USK first, making B stale.
    await rotateUskWithRecoveryCode(removeDeps(server, a), { entropy: a.id.recoveryEntropy });
    // Stale B rotates USK with the recovery code -> clears all device names.
    await rotateUskWithRecoveryCode(removeDeps(server, b), { entropy: a.id.recoveryEntropy });
    const cleared = server.chain(a.id.own.userId).at(-1)!;
    expect(cleared.list.devices.every((d) => d.encName.length === 0)).toBe(true);

    // Track the unwrapped seed buffer to verify zeroization in finally.
    let revealedSeed: Uint8Array | null = null;
    const origUnwrap = b.hardwareKeys.unwrap.bind(b.hardwareKeys);
    const unwrapSpy = vi.spyOn(b.hardwareKeys, "unwrap").mockImplementation(async (...args) => {
      const buf = await origUnwrap(...args);
      revealedSeed = buf;
      return buf;
    });

    await renameDevice(removeDeps(server, b), c.id.own.deviceId, "  Living Room Tablet  ");
    expect(revealedSeed).not.toBeNull();
    expect(revealedSeed!.every((byte) => byte === 0)).toBe(true);
    unwrapSpy.mockRestore();

    const latest = server.chain(a.id.own.userId).at(-1)!;
    const stored = await b.stores.deviceListStore.latest(a.id.own.userId);
    expect(stored?.signed.list.version).toBe(latest.list.version);
    const seedB = await seedOf(b);
    const renamedC = latest.list.devices.find((d) => d.deviceId === c.id.own.deviceId)!;
    expect(openDeviceName(seedB, c.id.own.deviceId, renamedC.encName)).toBe("Living Room Tablet");
  });

  it("renameDevice rejects blank names, unknown devices, and stale or missing USK", async () => {
    const { server, a, b } = await threeDevices();
    const versionBefore = server.chain(a.id.own.userId).at(-1)!.list.version;

    await expect(renameDevice(removeDeps(server, a), b.id.own.deviceId, "   ")).rejects.toMatchObject({
      name: "DeviceLinkError",
      code: "INVALID_NAME",
    });
    await expect(renameDevice(removeDeps(server, a), crypto.randomUUID(), "Phone")).rejects.toMatchObject({
      name: "DeviceLinkError",
      code: "NOT_IN_LIST",
    });

    // Rotate USK on A so B holds a stale USK; B must refuse to rename.
    await rotateUskWithRecoveryCode(removeDeps(server, a), { entropy: a.id.recoveryEntropy });
    await expect(renameDevice(removeDeps(server, b), a.id.own.deviceId, "New Name")).rejects.toMatchObject({
      name: "DeviceLinkError",
      code: "STALE_USK",
    });

    // Missing wrapped USK is also refused.
    const ownB = (await b.stores.ownIdentityStore.get())!;
    await b.stores.ownIdentityStore.save({ ...ownB, uskPrivateWrapped: new Uint8Array(0) });
    await expect(renameDevice(removeDeps(server, b), a.id.own.deviceId, "New Name")).rejects.toMatchObject({
      name: "DeviceLinkError",
      code: "STALE_USK",
    });

    // Only A's USK rotation advanced the list version; none of the rejected renames submitted.
    expect(server.chain(a.id.own.userId).at(-1)!.list.version).toBe(versionBefore + 1);
  });
});

describe("DeviceLinkService on a stale device", () => {
  it("hides names, reports uskStale, asks at once; names come back after adopting the new USK", async () => {
    const { server, a, b, c } = await threeDevices();
    const requestUsk = vi.fn(async () => 1);
    const svc = new DeviceLinkService({
      accountsApi: server.accountsApi,
      linkApi: { cosignRequests: async () => [] },
      ownIdentityStore: b.stores.ownIdentityStore,
      deviceListStore: b.stores.deviceListStore,
      hardwareKeys: b.hardwareKeys,
      catchUpGroups: async () => undefined,
      requestUsk,
      groupsCaughtUp: { has: async () => true, mark: async () => undefined },
      setTimer: () => null,
      clearTimer: () => undefined,
    });
    await svc.refresh();
    expect(svc.store.getState()).toMatchObject({ hasUsk: true, uskStale: false });
    expect(svc.store.getState().devices.every((d) => d.name !== null)).toBe(true);
    const asksBefore = requestUsk.mock.calls.length;

    await revokeDeviceWithMik(removeDeps(server, a), c.id.own.deviceId, { entropy: a.id.recoveryEntropy });
    await svc.refresh();
    expect(svc.store.getState()).toMatchObject({ hasUsk: false, uskStale: true });
    expect(svc.store.getState().devices.every((d) => d.name === null)).toBe(true);
    expect(requestUsk.mock.calls.length).toBe(asksBefore + 1);

    const ca = control(server, a);
    const cb = control(server, b);
    await ca.ctl.pushUskUpdate();
    await cb.ctl.handle(ca.sent[0]!.plaintext, ctxOf(a));
    await svc.refresh();
    expect(svc.store.getState()).toMatchObject({ hasUsk: true, uskStale: false });
    expect(svc.store.getState().devices.every((d) => d.name !== null)).toBe(true);
  });
});

describe("P2-09 write-ahead pending USK crash & timeout recovery", () => {
  function makeLinkService(
    server: FakeIdentityServer,
    p: Phone,
    onUskRotated?: (e: UskRotatedEvent) => Promise<unknown>,
  ) {
    return new DeviceLinkService({
      accountsApi: server.accountsApi,
      linkApi: { cosignRequests: async () => [] },
      ownIdentityStore: p.stores.ownIdentityStore,
      deviceListStore: p.stores.deviceListStore,
      hardwareKeys: p.hardwareKeys,
      catchUpGroups: async () => undefined,
      requestUsk: async () => 0,
      onUskRotated,
      groupsCaughtUp: { has: async () => true, mark: async () => undefined },
      setTimer: () => null,
      clearTimer: () => undefined,
    });
  }

  it.each(["revoke", "rotate"] as const)(
    "recovers automatically when app crashes between server accept and local save (%s)",
    async (mode) => {
      const { server, a, c } = await threeDevices();
      const oldOwn = (await a.stores.ownIdentityStore.get())!;
      const crashingStore = {
        get: () => a.stores.ownIdentityStore.get(),
        clear: () => a.stores.ownIdentityStore.clear(),
        savePendingUsk: (pending: Parameters<typeof a.stores.ownIdentityStore.savePendingUsk>[0]) =>
          a.stores.ownIdentityStore.savePendingUsk(pending),
        getPendingUsk: () => a.stores.ownIdentityStore.getPendingUsk(),
        clearPendingUsk: () => a.stores.ownIdentityStore.clearPendingUsk(),
        save: async () => {
          throw new Error("simulated crash before local save");
        },
      };

      const deps = { ...removeDeps(server, a), ownIdentityStore: crashingStore };
      if (mode === "revoke") {
        await expect(revokeDeviceWithMik(deps, c.id.own.deviceId, { entropy: a.id.recoveryEntropy })).rejects.toThrow("simulated crash");
      } else {
        await expect(rotateUskWithRecoveryCode(deps, { entropy: a.id.recoveryEntropy })).rejects.toThrow("simulated crash");
      }

      // Server accepted the new USK, active own_identity still has oldUsk, and pendingUsk is staged.
      const latestOnServer = server.chain(a.id.own.userId).at(-1)!.list;
      expect((await a.stores.ownIdentityStore.get())!.uskPublic).toEqual(oldOwn.uskPublic);
      const pending = await a.stores.ownIdentityStore.getPendingUsk();
      expect(pending).not.toBeNull();
      expect(pending!.uskPublic).toEqual(latestOnServer.uskPublic);
      expect(pending!.listVersion).toBe(latestOnServer.version);

      // Next sync / launch promotes pendingUsk, clears the pending slot, decrypts names, and fires onUskRotated.
      const onUskRotated = vi.fn(async () => undefined);
      const svc = makeLinkService(server, a, onUskRotated);
      await svc.refresh();

      expect((await a.stores.ownIdentityStore.get())!.uskPublic).toEqual(latestOnServer.uskPublic);
      expect(await a.stores.ownIdentityStore.getPendingUsk()).toBeNull();
      expect(svc.store.getState()).toMatchObject({ hasUsk: true, uskStale: false });
      expect(svc.store.getState().devices.every((d) => d.name !== null)).toBe(true);
      expect(onUskRotated).toHaveBeenCalledTimes(1);
      expect(onUskRotated).toHaveBeenCalledWith({
        oldUskPublic: oldOwn.uskPublic,
        newUskPublic: latestOnServer.uskPublic,
        listVersion: latestOnServer.version,
      });
    },
  );

  it("recovers automatically after a network timeout when the server already committed the list", async () => {
    const { server, a } = await threeDevices();
    const oldOwn = (await a.stores.ownIdentityStore.get())!;
    const flakySubmit = {
      submitDeviceList: async (userId: string, body: { signedDeviceListBase64: string }) => {
        await server.accountsApi.submitDeviceList(userId, body);
        throw new Error("network timeout after server commit");
      },
    };

    await expect(
      rotateUskWithRecoveryCode({ ...removeDeps(server, a), submit: flakySubmit }, { entropy: a.id.recoveryEntropy }),
    ).rejects.toThrow("network timeout");

    const latestOnServer = server.chain(a.id.own.userId).at(-1)!.list;
    expect((await a.stores.ownIdentityStore.get())!.uskPublic).toEqual(oldOwn.uskPublic);
    expect((await a.stores.ownIdentityStore.getPendingUsk())!.uskPublic).toEqual(latestOnServer.uskPublic);

    const onUskRotated = vi.fn(async () => undefined);
    const svc = makeLinkService(server, a, onUskRotated);
    await svc.refresh();

    expect((await a.stores.ownIdentityStore.get())!.uskPublic).toEqual(latestOnServer.uskPublic);
    expect(await a.stores.ownIdentityStore.getPendingUsk()).toBeNull();
    expect(svc.store.getState()).toMatchObject({ hasUsk: true, uskStale: false });
    expect(svc.store.getState().devices.every((d) => d.name !== null)).toBe(true);
    expect(onUskRotated).toHaveBeenCalledTimes(1);
  });

  it("clears pendingUsk immediately on definite 4xx server rejection and leaves oldUsk untouched", async () => {
    const { server, a } = await threeDevices();
    const oldOwn = (await a.stores.ownIdentityStore.get())!;

    for (const status of [400, 409]) {
      const rejectingSubmit = {
        submitDeviceList: async () => {
          throw new ApiError(`rejected ${status}`, status);
        },
      };
      await expect(
        rotateUskWithRecoveryCode({ ...removeDeps(server, a), submit: rejectingSubmit }, { entropy: a.id.recoveryEntropy }),
      ).rejects.toThrow(`rejected ${status}`);

      expect(await a.stores.ownIdentityStore.getPendingUsk()).toBeNull();
      expect((await a.stores.ownIdentityStore.get())!.uskPublic).toEqual(oldOwn.uskPublic);
    }
  });

  it("discards pendingUsk when the timed-out request never reached the server", async () => {
    const { server, a } = await threeDevices();
    const oldOwn = (await a.stores.ownIdentityStore.get())!;
    const droppingSubmit = {
      submitDeviceList: async () => {
        throw new Error("socket closed before reaching server");
      },
    };

    await expect(
      rotateUskWithRecoveryCode({ ...removeDeps(server, a), submit: droppingSubmit }, { entropy: a.id.recoveryEntropy }),
    ).rejects.toThrow("socket closed");

    expect(await a.stores.ownIdentityStore.getPendingUsk()).not.toBeNull();

    const onUskRotated = vi.fn(async () => undefined);
    const svc = makeLinkService(server, a, onUskRotated);
    await svc.refresh();

    expect(await a.stores.ownIdentityStore.getPendingUsk()).toBeNull();
    expect((await a.stores.ownIdentityStore.get())!.uskPublic).toEqual(oldOwn.uskPublic);
    expect(svc.store.getState()).toMatchObject({ hasUsk: true, uskStale: false });
    expect(onUskRotated).not.toHaveBeenCalled();
  });

  it("discards pendingUsk and does not promote it when the server moved on to a different USK", async () => {
    const { server, a, b } = await threeDevices();
    const oldOwn = (await a.stores.ownIdentityStore.get())!;
    const droppingSubmit = {
      submitDeviceList: async () => {
        throw new Error("offline");
      },
    };

    // Device A stages a pending USK that never reaches the server.
    await expect(
      rotateUskWithRecoveryCode({ ...removeDeps(server, a), submit: droppingSubmit }, { entropy: a.id.recoveryEntropy }),
    ).rejects.toThrow("offline");
    expect(await a.stores.ownIdentityStore.getPendingUsk()).not.toBeNull();

    // Device B rotates the account's USK to a different key on the server.
    await rotateUskWithRecoveryCode(removeDeps(server, b), { entropy: a.id.recoveryEntropy });

    const onUskRotated = vi.fn(async () => undefined);
    const svc = makeLinkService(server, a, onUskRotated);
    await svc.refresh();

    expect(await a.stores.ownIdentityStore.getPendingUsk()).toBeNull();
    expect((await a.stores.ownIdentityStore.get())!.uskPublic).toEqual(oldOwn.uskPublic);
    expect(svc.store.getState()).toMatchObject({ hasUsk: false, uskStale: true });
    expect(onUskRotated).not.toHaveBeenCalled();
  });
});
