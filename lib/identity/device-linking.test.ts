/**
 * Step 8 QR linking (client logic) against the in-process FakeIdentityServer: QR + fingerprint,
 * sealed approval, pending / MIK-instant / two-device-instant adds, co-sign checks, veto and
 * recovery-code removal. Every test registers fresh accounts (fresh recovery codes, fresh keys).
 */
import { beforeAll, describe, expect, it } from "vitest";

import { base64ToBytes, bytesToBase64 } from "@/lib/crypto/encoding";
import { ensureSignalInitialized } from "@/lib/crypto/init-signal";
import { decodeDeviceList } from "@/lib/identity/codec";
import {
  DeviceLinkError,
  approveLinkPending,
  approveLinkWithMik,
  checkCosignRequest,
  completeLink,
  cosignLink,
  encodeLinkQr,
  inspectLink,
  linkFingerprint,
  linkSafetyCode,
  openApproval,
  parseLinkQr,
  pollLink,
  revokeDeviceWithMik,
  sealApproval,
  startCosign,
  strengthenPolicyWithDsk,
  vetoDevice,
  type ApprovalPayload,
  type ApproverDeps,
} from "@/lib/identity/device-linking";
import { DEFAULT_POLICY } from "@/lib/identity/types";
import { FakeIdentityServer } from "@/lib/test/fake-identity-server";
import { TEST_LOGIN_ORIGIN } from "@/lib/test/identity-fixtures";
import { finish, newLink, registered, secondActive } from "@/lib/test/link-fixtures";

const H48 = 48 * 3600_000;
const uname = (l: string) => `${l}_${crypto.randomUUID().slice(0, 8)}`;
const rnd = (n: number) => crypto.getRandomValues(new Uint8Array(n));

beforeAll(async () => {
  await ensureSignalInitialized();
});

describe("link QR + fingerprint", () => {
  const qr = () => ({ linkId: crypto.randomUUID(), secret: rnd(32), ephemeralPublic: rnd(32), fingerprint: rnd(16), name: "Galaxy S24 ✓" });

  it("round-trips with and without the optional name", () => {
    const q = qr();
    const back = parseLinkQr(encodeLinkQr(q));
    expect(back.linkId).toBe(q.linkId);
    expect(back.secret).toEqual(q.secret);
    expect(back.ephemeralPublic).toEqual(q.ephemeralPublic);
    expect(back.fingerprint).toEqual(q.fingerprint);
    expect(back.name).toBe(q.name);
    expect(parseLinkQr(encodeLinkQr({ ...q, name: null })).name).toBeNull();
  });

  it("truncates a long name to fit and still parses", () => {
    const q = { ...qr(), name: "x".repeat(200) };
    expect(parseLinkQr(encodeLinkQr(q)).name!.length).toBeLessThanOrEqual(64);
  });

  it.each([
    ["other prefix", (s: string) => s.replace("gdot-link:v1:", "gdot-link:v2:")],
    ["too few fields", (s: string) => s.split(":").slice(0, 4).join(":")],
    ["bad link id", (s: string) => s.replace(/^(gdot-link:v1:)[^:]+/, "$1not-a-uuid")],
    ["short secret", (s: string) => { const p = s.split(":"); p[3] = "AAAA"; return p.join(":"); }],
    ["garbage", () => "hello"],
  ])("rejects a bad QR (%s)", (_n, mutate) => {
    const text = mutate(encodeLinkQr({ ...qr(), name: null }));
    expect(() => parseLinkQr(text)).toThrow(DeviceLinkError);
  });

  it("fingerprint binds every key; safety code is 8 digits", () => {
    const base = { deviceId: crypto.randomUUID(), identityKey: rnd(33), dskPublic: rnd(65), hwLevel: "STRONGBOX" as const, ephemeralPublic: rnd(32) };
    const fp = linkFingerprint(base);
    expect(fp.length).toBe(16);
    expect(linkSafetyCode(fp)).toMatch(/^\d{4} \d{4}$/);
    for (const changed of [
      { ...base, deviceId: crypto.randomUUID() },
      { ...base, identityKey: rnd(33) },
      { ...base, dskPublic: rnd(65) },
      { ...base, hwLevel: "TEE" as const },
      { ...base, ephemeralPublic: rnd(32) },
    ])
      expect(linkFingerprint(changed)).not.toEqual(fp);
  });
});

describe("sealed approval", () => {
  const payload = (): ApprovalPayload => ({
    v: 1,
    mode: "pending",
    accountId: crypto.randomUUID(),
    userId: crypto.randomUUID(),
    username: uname("u"),
    mikPublicBase64: bytesToBase64(rnd(32)),
    contacts: [],
  });
  async function eph() {
    const { x25519 } = await import("@noble/curves/ed25519.js");
    const priv = x25519.utils.randomSecretKey();
    return { priv, pub: x25519.getPublicKey(priv) };
  }

  it("opens only with the right link id, secret and ephemeral key", async () => {
    const k = await eph();
    const linkId = crypto.randomUUID();
    const secret = rnd(32);
    const p = payload();
    const sealed = sealApproval({ linkId, secret, ephemeralPublic: k.pub }, p);
    expect(openApproval(linkId, secret, k.priv, sealed)).toEqual(p);
    expect(() => openApproval(linkId, rnd(32), k.priv, sealed)).toThrow(/decrypted/);
    expect(() => openApproval(crypto.randomUUID(), secret, k.priv, sealed)).toThrow(DeviceLinkError);
    const other = await eph();
    expect(() => openApproval(linkId, secret, other.priv, sealed)).toThrow(DeviceLinkError);
    const flipped = sealed.slice();
    flipped[flipped.length - 1] = flipped[flipped.length - 1]! ^ 1;
    expect(() => openApproval(linkId, secret, k.priv, flipped)).toThrow(DeviceLinkError);
    expect(() => openApproval(linkId, secret, k.priv, sealed.slice(0, 40))).toThrow(/malformed/);
  });

  it("rejects an incomplete payload", async () => {
    const k = await eph();
    const linkId = crypto.randomUUID();
    const secret = rnd(32);
    const sealed = sealApproval({ linkId, secret, ephemeralPublic: k.pub }, { ...payload(), mode: "weird" as "pending" });
    expect(() => openApproval(linkId, secret, k.priv, sealed)).toThrow(/incomplete/);
  });
});

describe("signed waiting period on the new phone (P2-17)", () => {
  const SKEW = 5 * 3600_000;
  for (const skew of [0, SKEW, -SKEW]) {
    it("pendingWindowHours is the signed 48 h with a clock skew of " + skew / 3600_000 + " h", async () => {
      const server = new FakeIdentityServer();
      const a = await registered(server);
      const b = await newLink(server);
      await approveLinkPending(a.approver, await inspectLink(server.linkSessionsApi, b.started.qr));
      const { done } = await finish(server, b, () => Date.now() + skew);
      expect(done.state).toBe("PENDING");
      expect(done.pendingWindowHours).toBe(48);
    });
  }

  it("pendingWindowHours follows a custom 72 h policy even when the new phone's clock is hours off", async () => {
    const server = new FakeIdentityServer();
    const a = await registered(server);
    await strengthenPolicyWithDsk({ ...a.approver, submit: server.accountsApi }, { ...DEFAULT_POLICY, pendingWindowHours: 72 });
    const b = await newLink(server);
    const r = await approveLinkPending(a.approver, await inspectLink(server.linkSessionsApi, b.started.qr));
    const { done } = await finish(server, b, () => Date.now() + 7 * 3600_000);
    expect(done.state).toBe("PENDING");
    expect(done.activatesAt).toBe(r.activatesAt);
    expect(done.pendingWindowHours).toBe(72);
  });

  it("pendingWindowHours is null for an instant recovery-code add", async () => {
    const server = new FakeIdentityServer();
    const a = await registered(server);
    const b = await newLink(server);
    await approveLinkWithMik(a.approver, await inspectLink(server.linkSessionsApi, b.started.qr), { entropy: a.id.recoveryEntropy });
    const { done } = await finish(server, b);
    expect(done.state).toBe("ACTIVE");
    expect(done.pendingWindowHours).toBeNull();
  });
});

describe("linking flows (fake server)", () => {
  it("pending add: same check code on both phones, B logs in PENDING for 48 h without the USK; result is read-once", async () => {
    const server = new FakeIdentityServer();
    const a = await registered(server);
    const b = await newLink(server);
    const scanned = await inspectLink(server.linkSessionsApi, b.started.qr);
    expect(scanned.safetyCode).toBe(b.started.safetyCode);
    expect(scanned.qr.name).toBe("Pixel 9");
    expect((await pollLink(server.linkSessionsApi, b.started)).status).toBe("waiting");

    const t0 = Date.now();
    const r = await approveLinkPending(a.approver, scanned);
    expect(r.activatesAt).toBeGreaterThanOrEqual(t0 + H48 - 1000);
    // B's identity must not be written before completion succeeds.
    expect(await b.stores.ownIdentityStore.get()).toBeNull();

    const { done, setTokens } = await finish(server, b);
    expect(done.state).toBe("PENDING");
    expect(done.activatesAt).toBe(r.activatesAt);
    expect(done.own.userId).toBe(a.id.own.userId);
    expect(done.own.uskPrivateWrapped.length).toBe(0);
    expect(done.contacts).toEqual(a.approver.contacts);
    expect(setTokens).toHaveBeenCalledWith(expect.objectContaining({ userId: a.id.own.userId, deviceId: b.started.device.deviceId }));
    expect((await b.stores.identityStore.getLocalIdentity())?.username).toBe(a.id.username);
    expect(await b.stores.ownIdentityStore.get()).toMatchObject({ deviceId: b.started.device.deviceId });
    // Read-once: a second poll is "gone".
    await expect(pollLink(server.linkSessionsApi, b.started)).rejects.toMatchObject({ code: "EXPIRED" });
    // The approver's local chain advanced too.
    expect((await a.stores.deviceListStore.latest(a.id.own.userId))?.signed.list.version).toBe(2);
  });

  it("instant add with the recovery code: B is ACTIVE and gets the account's USK", async () => {
    const server = new FakeIdentityServer();
    const a = await registered(server);
    const b = await newLink(server);
    const scanned = await inspectLink(server.linkSessionsApi, b.started.qr);
    await approveLinkWithMik(a.approver, scanned, { entropy: a.id.recoveryEntropy });
    const { done } = await finish(server, b);
    expect(done.state).toBe("ACTIVE");
    expect(done.pendingWindowHours).toBeNull();
    expect(done.activatesAt).toBeNull();
    expect(done.own.uskPrivateWrapped.length).toBeGreaterThan(0);
    expect(server.chain(a.id.own.userId).at(-1)!.signer.kind).toBe("MIK");
  });

  it("instant add with a wrong recovery code is refused and nothing is approved", async () => {
    const server = new FakeIdentityServer();
    const a = await registered(server);
    const b = await newLink(server);
    const scanned = await inspectLink(server.linkSessionsApi, b.started.qr);
    await expect(approveLinkWithMik(a.approver, scanned, { entropy: rnd(32) })).rejects.toThrow();
    expect((await pollLink(server.linkSessionsApi, b.started)).status).toBe("waiting");
    expect(server.chain(a.id.own.userId)).toHaveLength(1);
  });

  it("refuses to link when the server's copy of the device does not match the QR (MITM)", async () => {
    const server = new FakeIdentityServer();
    const b = await newLink(server);
    server.links.get(b.started.linkId)!.body.identityKeyBase64 = bytesToBase64(rnd(33));
    await expect(inspectLink(server.linkSessionsApi, b.started.qr)).rejects.toMatchObject({ code: "FINGERPRINT_MISMATCH" });
  });

  it("an expired code is reported as EXPIRED on both phones", async () => {
    const server = new FakeIdentityServer();
    const b = await newLink(server);
    server.expireLink(b.started.linkId);
    await expect(inspectLink(server.linkSessionsApi, b.started.qr)).rejects.toMatchObject({ code: "EXPIRED" });
    await expect(pollLink(server.linkSessionsApi, b.started)).rejects.toMatchObject({ code: "EXPIRED" });
  });

  it("completeLink refuses an approval for another account and writes nothing", async () => {
    const server = new FakeIdentityServer();
    const a = await registered(server);
    const b = await newLink(server);
    await approveLinkPending(a.approver, await inspectLink(server.linkSessionsApi, b.started.qr));
    const outcome = await pollLink(server.linkSessionsApi, b.started);
    if (outcome.status !== "approved") throw new Error("expected approved");
    await expect(
      completeLink({
        started: b.started,
        outcome: { ...outcome, userId: crypto.randomUUID() },
        authApi: server.authApi,
        accountsApi: server.accountsApi,
        setTokens: async () => undefined,
        hardwareKeys: b.hardwareKeys,
        identityStore: b.stores.identityStore,
        cryptoKeyStore: b.stores.cryptoKeyStore,
        ownIdentityStore: b.stores.ownIdentityStore,
        deviceListStore: b.stores.deviceListStore,
        loginOrigin: TEST_LOGIN_ORIGIN,
      }),
    ).rejects.toMatchObject({ code: "WRONG_ACCOUNT" });
    expect(await b.stores.ownIdentityStore.get()).toBeNull();
    expect(await b.stores.identityStore.getLocalIdentity()).toBeNull();
  });

  it("a pending device cannot approve other devices", async () => {
    const server = new FakeIdentityServer();
    const a = await registered(server);
    const b = await newLink(server);
    await approveLinkPending(a.approver, await inspectLink(server.linkSessionsApi, b.started.qr));
    const { done } = await finish(server, b);
    const c = await newLink(server);
    const bApprover: ApproverDeps = { ...a.approver, hardwareKeys: b.hardwareKeys, own: done.own, deviceListStore: b.stores.deviceListStore };
    await expect(approveLinkPending(bApprover, await inspectLink(server.linkSessionsApi, c.started.qr))).rejects.toMatchObject({ code: "NOT_ACTIVE" });
  });
});

describe("two-device instant add (co-sign)", () => {
  it("A proposes, A2 checks and co-signs: B is ACTIVE with the USK; the stored list is DSK2", async () => {
    const server = new FakeIdentityServer();
    const a = await registered(server);
    const a2 = await secondActive(server, a);
    const b = await newLink(server);
    const scanned = await inspectLink(server.linkSessionsApi, b.started.qr);
    await startCosign(a.approver, scanned);
    expect((await pollLink(server.linkSessionsApi, b.started)).status).toBe("cosign_pending");

    const [req] = await server.linkSessionsApi.cosignRequests();
    const check = await checkCosignRequest(a2.approver, req!);
    expect(check.firstDeviceId).toBe(a.id.own.deviceId);
    expect(check.newDevice.deviceId).toBe(b.started.device.deviceId);
    await cosignLink(a2.approver, check);

    const last = server.chain(a.id.own.userId).at(-1)!;
    expect(last.signer.kind).toBe("DSK2");
    const { done } = await finish(server, b);
    expect(done.state).toBe("ACTIVE");
    expect(done.pendingWindowHours).toBeNull();
    expect(done.own.uskPrivateWrapped.length).toBeGreaterThan(0);
    expect((await a2.stores.deviceListStore.latest(a.id.own.userId))?.signed.list.version).toBe(last.list.version);
  });

  it("needs a second active device", async () => {
    const server = new FakeIdentityServer();
    const a = await registered(server);
    const b = await newLink(server);
    await expect(startCosign(a.approver, await inspectLink(server.linkSessionsApi, b.started.qr))).rejects.toMatchObject({ code: "NOT_ACTIVE" });
  });

  it("the second device rejects tampered or self-made requests", async () => {
    const server = new FakeIdentityServer();
    const a = await registered(server);
    const a2 = await secondActive(server, a);
    const b = await newLink(server);
    await startCosign(a.approver, await inspectLink(server.linkSessionsApi, b.started.qr));
    const [req] = await server.linkSessionsApi.cosignRequests();
    // The first device cannot be its own second approver.
    await expect(checkCosignRequest(a.approver, req!)).rejects.toThrow(/another active device/);
    // Forged first signature.
    await expect(checkCosignRequest(a2.approver, { ...req!, firstSignatureBase64: bytesToBase64(rnd(64)) })).rejects.toThrow(/signature/);
    // Request claims a different new device than the draft adds.
    await expect(
      checkCosignRequest(a2.approver, { ...req!, newDevice: { ...req!.newDevice, identityKeyBase64: bytesToBase64(rnd(33)) } }),
    ).rejects.toThrow(/does not match/);
    // Malformed body.
    await expect(checkCosignRequest(a2.approver, { ...req!, draftBodyBase64: bytesToBase64(rnd(40)) })).rejects.toMatchObject({ code: "BAD_DRAFT" });
    // A draft that does not extend the current list (someone else changed it meanwhile).
    const draft = decodeDeviceList(base64ToBytes(req!.draftBodyBase64));
    expect(draft.version).toBe(server.chain(a.id.own.userId).at(-1)!.list.version + 1);
    const c = await newLink(server);
    await approveLinkPending(a2.approver, await inspectLink(server.linkSessionsApi, c.started.qr));
    await expect(checkCosignRequest(a2.approver, req!)).rejects.toThrow(/does not extend/);
  });
});

describe("veto and removal", () => {
  it("another active device vetoes a pending device; B is gone from the list", async () => {
    const server = new FakeIdentityServer();
    const a = await registered(server);
    const a2 = await secondActive(server, a);
    const b = await newLink(server);
    await approveLinkPending(a.approver, await inspectLink(server.linkSessionsApi, b.started.qr));
    await vetoDevice({ ...a2.approver, submit: server.accountsApi }, b.started.device.deviceId);
    const last = server.chain(a.id.own.userId).at(-1)!.list;
    expect(last.devices.some((d) => d.deviceId === b.started.device.deviceId)).toBe(false);
    expect(last.removed).toEqual([{ deviceId: b.started.device.deviceId, reason: "VETO" }]);
  });

  it("an active device cannot be vetoed (only pending ones)", async () => {
    const server = new FakeIdentityServer();
    const a = await registered(server);
    const a2 = await secondActive(server, a);
    await expect(vetoDevice({ ...a.approver, submit: server.accountsApi }, a2.id.own.deviceId)).rejects.toMatchObject({ code: "NOT_IN_LIST" });
  });

  it("removes another device with the recovery code; refuses this phone and a wrong code", async () => {
    const server = new FakeIdentityServer();
    const a = await registered(server);
    const a2 = await secondActive(server, a);
    const d = { ...a.approver, submit: server.accountsApi, ownIdentityStore: a.stores.ownIdentityStore };
    await expect(revokeDeviceWithMik(d, a.id.own.deviceId, { entropy: a.id.recoveryEntropy })).rejects.toMatchObject({ code: "NOT_IN_LIST" });
    await expect(revokeDeviceWithMik(d, a2.id.own.deviceId, { entropy: rnd(32) })).rejects.toThrow();
    await revokeDeviceWithMik(d, a2.id.own.deviceId, { entropy: a.id.recoveryEntropy });
    const last = server.chain(a.id.own.userId).at(-1)!.list;
    expect(last.devices.map((x) => x.deviceId)).toEqual([a.id.own.deviceId]);
    expect(last.removed).toEqual([{ deviceId: a2.id.own.deviceId, reason: "REVOKE" }]);
  });
});

