/**
 * Phase 2 round 9 (client side): approval policies against the in-process FakeIdentityServer.
 * Strengthen with one device / weaken only with the recovery code, the pending window from the
 * policy, "two devices to add", and removing a device with two OTHER devices (request → re-check →
 * co-sign → server). Every test registers its own fresh accounts and devices.
 */
import { beforeAll, describe, expect, it } from "vitest";

import { bytesToBase64 } from "@/lib/crypto/encoding";
import { ensureSignalInitialized } from "@/lib/crypto/init-signal";
import {
  DeviceLinkError,
  approveLinkPending,
  approveLinkWithMik,
  changePolicyWithMik,
  checkCosignRequest,
  checkRemovalCosign,
  cosignLink,
  cosignRemoval,
  inspectLink,
  startCosign,
  startRemovalCosign,
  strengthenPolicyWithDsk,
  verifiedOwnChain,
  type RemovalCosignRequest,
} from "@/lib/identity/device-linking";
import { PolicyError, assertValidPolicy, buildDeviceList, removalByDevicesBlocker } from "@/lib/identity/device-list";
import { RemovalCosignService } from "@/lib/identity/removal-cosign-service";
import { validateChain } from "@/lib/identity/transition";
import { DEFAULT_POLICY, type DevicePolicy } from "@/lib/identity/types";
import { FakeIdentityServer } from "@/lib/test/fake-identity-server";
import { newLink, registered, secondActive } from "@/lib/test/link-fixtures";

const H = 3600_000;
const STRICT: DevicePolicy = { pendingWindowHours: 72, addMode: "cosign", removeByDevices: "off" };
const rnd = (n: number) => crypto.getRandomValues(new Uint8Array(n));

beforeAll(async () => {
  await ensureSignalInitialized();
});

type Phone = Awaited<ReturnType<typeof registered>>;
const sub = (server: FakeIdentityServer, p: Phone) => ({ ...p.approver, submit: server.accountsApi });
const latest = (server: FakeIdentityServer, p: Phone) => server.chain(p.id.own.userId).at(-1)!;

/** Account with three ACTIVE devices (a = first, a2, a3) and removal by two devices turned on. */
async function threeDevices(server: FakeIdentityServer, removeByDevices: "off" | "cosign" = "cosign") {
  const a = await registered(server);
  const a2 = await secondActive(server, a);
  const a3 = await secondActive(server, a);
  if (removeByDevices === "cosign")
    await changePolicyWithMik(sub(server, a), { ...DEFAULT_POLICY, removeByDevices: "cosign" }, { entropy: a.id.recoveryEntropy.slice() });
  return { a, a2, a3 };
}

describe("policy values", () => {
  it.each([
    [{ ...DEFAULT_POLICY, pendingWindowHours: 23 }],
    [{ ...DEFAULT_POLICY, pendingWindowHours: 169 }],
    [{ ...DEFAULT_POLICY, pendingWindowHours: 48.5 }],
    [{ ...DEFAULT_POLICY, addMode: "nope" as never }],
    [{ ...DEFAULT_POLICY, removeByDevices: "nope" as never }],
  ])("refuses an invalid policy %#", (p) => {
    expect(() => assertValidPolicy(p)).toThrow(PolicyError);
  });

  it("accepts the whole allowed range", () => {
    for (const h of [24, 48, 168]) expect(() => assertValidPolicy({ ...DEFAULT_POLICY, pendingWindowHours: h })).not.toThrow();
  });

  it("buildDeviceList carries the previous policy unless told otherwise", async () => {
    const server = new FakeIdentityServer();
    const a = await registered(server);
    await strengthenPolicyWithDsk(sub(server, a), STRICT);
    const prev = latest(server, a);
    expect(buildDeviceList({ prev, account: { ...prev.list }, devices: prev.list.devices, issuedAt: Date.now() }).list.policy).toEqual(STRICT);
    expect(buildDeviceList({ prev: null, account: { ...prev.list }, devices: prev.list.devices, issuedAt: Date.now() }).list.policy).toEqual(DEFAULT_POLICY);
  });
});

describe("changing the policy", () => {
  it("one device may make the account stricter; the chain stays valid and the devices are untouched", async () => {
    const server = new FakeIdentityServer();
    const a = await registered(server);
    const before = latest(server, a).list.devices;
    await strengthenPolicyWithDsk(sub(server, a), STRICT);
    const chain = server.chain(a.id.own.userId);
    expect(validateChain(chain)).toEqual({ ok: true });
    expect(chain.at(-1)!.list.policy).toEqual(STRICT);
    expect(chain.at(-1)!.signer).toEqual({ kind: "DSK", deviceId: a.id.own.deviceId });
    expect(chain.at(-1)!.list.devices).toEqual(before);
    expect((await a.stores.deviceListStore.latest(a.id.own.userId))?.signed.list.policy).toEqual(STRICT);
  });

  it("one device cannot make it weaker (no request is sent); an unchanged policy is refused", async () => {
    const server = new FakeIdentityServer();
    const a = await registered(server);
    await strengthenPolicyWithDsk(sub(server, a), STRICT);
    const version = latest(server, a).list.version;
    for (const weaker of [
      { ...STRICT, pendingWindowHours: 48 },
      { ...STRICT, addMode: "pending" as const },
      { ...STRICT, removeByDevices: "cosign" as const },
    ])
      await expect(strengthenPolicyWithDsk(sub(server, a), weaker)).rejects.toMatchObject({ code: "NEEDS_RECOVERY_CODE" });
    await expect(strengthenPolicyWithDsk(sub(server, a), STRICT)).rejects.toMatchObject({ code: "UNCHANGED" });
    expect(latest(server, a).list.version).toBe(version);
  });

  it("the recovery code makes it weaker again; a wrong code changes nothing", async () => {
    const server = new FakeIdentityServer();
    const a = await registered(server);
    await strengthenPolicyWithDsk(sub(server, a), STRICT);
    await expect(changePolicyWithMik(sub(server, a), DEFAULT_POLICY, { entropy: rnd(32) })).rejects.toThrow();
    expect(latest(server, a).list.policy).toEqual(STRICT);
    await changePolicyWithMik(sub(server, a), DEFAULT_POLICY, { entropy: a.id.recoveryEntropy.slice() });
    expect(latest(server, a).list.policy).toEqual(DEFAULT_POLICY);
    expect(latest(server, a).signer.kind).toBe("MIK");
  });
});

describe("the policy sets how a new device is added", () => {
  it("the waiting time is the account's: 72 h and 24 h instead of 48 h", async () => {
    for (const hours of [72, 24]) {
      const server = new FakeIdentityServer();
      const a = await registered(server);
      if (hours === 72) await strengthenPolicyWithDsk(sub(server, a), { ...DEFAULT_POLICY, pendingWindowHours: 72 });
      else await changePolicyWithMik(sub(server, a), { ...DEFAULT_POLICY, pendingWindowHours: 24 }, { entropy: a.id.recoveryEntropy.slice() });
      const b = await newLink(server);
      const t0 = Date.now();
      const r = await approveLinkPending(a.approver, await inspectLink(server.linkSessionsApi, b.started.qr));
      expect(r.activatesAt).toBeGreaterThanOrEqual(t0 + hours * H - 1000);
      expect(r.activatesAt).toBeLessThanOrEqual(Date.now() + hours * H + 1000);
      expect(validateChain(server.chain(a.id.own.userId))).toEqual({ ok: true });
    }
  });

  it("with 'two devices to add' a waiting-time add is refused up front and nothing reaches the server", async () => {
    const server = new FakeIdentityServer();
    const a = await registered(server);
    await strengthenPolicyWithDsk(sub(server, a), STRICT);
    const b = await newLink(server);
    const scanned = await inspectLink(server.linkSessionsApi, b.started.qr);
    const version = latest(server, a).list.version;
    await expect(approveLinkPending(a.approver, scanned)).rejects.toMatchObject({ code: "POLICY_REFUSES" });
    expect(latest(server, a).list.version).toBe(version);
  });

  it("with 'two devices to add' the server itself refuses a pending list built by hand", async () => {
    const server = new FakeIdentityServer();
    const a = await registered(server);
    await strengthenPolicyWithDsk(sub(server, a), STRICT);
    // The same list the old client would build: strip the policy guard by switching the policy back locally, then ask the server.
    const b = await newLink(server);
    const scanned = await inspectLink(server.linkSessionsApi, b.started.qr);
    const { endorsedPendingEntry, signListWithDsk, accountKeysOf } = await import("@/lib/identity/device-list");
    const prev = latest(server, a);
    const issuedAt = Date.now();
    const entry = await endorsedPendingEntry({
      hardwareKeys: a.hardwareKeys,
      endorserDeviceId: a.id.own.deviceId,
      endorserAlias: a.id.own.dskAlias,
      accountId: a.id.own.accountId,
      device: scanned.keys,
      addedInVersion: prev.list.version + 1,
      issuedAt,
      windowMs: 72 * H,
      encName: new Uint8Array(0),
    });
    const next = await signListWithDsk(
      a.hardwareKeys,
      a.id.own.deviceId,
      buildDeviceList({ prev, account: accountKeysOf(prev.list), devices: [...prev.list.devices, entry], issuedAt }),
      a.id.own.dskAlias,
    );
    await expect(
      server.linkSessionsApi.approve(scanned.qr.linkId, {
        secretBase64: bytesToBase64(scanned.qr.secret),
        signedDeviceListBase64: bytesToBase64(next.wire),
        approvalCiphertextBase64: bytesToBase64(rnd(60)),
      }),
    ).rejects.toThrow(/PENDING_ADD_FORBIDDEN_BY_POLICY|forbidden|policy/i);
    expect(latest(server, a).list.version).toBe(prev.list.version);
  });

  it("two devices (A proposes, A2 co-signs) and the recovery code still add a device under 'two devices to add'", async () => {
    const server = new FakeIdentityServer();
    const a = await registered(server);
    const a2 = await secondActive(server, a);
    await strengthenPolicyWithDsk(sub(server, a), STRICT);

    const b = await newLink(server);
    await startCosign(a.approver, await inspectLink(server.linkSessionsApi, b.started.qr));
    const [req] = await server.linkSessionsApi.cosignRequests();
    await cosignLink(a2.approver, await checkCosignRequest(a2.approver, req!));
    expect(latest(server, a).signer.kind).toBe("DSK2");
    expect(latest(server, a).list.devices.find((d) => d.deviceId === b.started.device.deviceId)?.state).toBe("ACTIVE");

    const c = await newLink(server, "Pixel 10");
    await approveLinkWithMik(a.approver, await inspectLink(server.linkSessionsApi, c.started.qr), { entropy: a.id.recoveryEntropy.slice() });
    expect(latest(server, a).signer.kind).toBe("MIK");
    expect(validateChain(server.chain(a.id.own.userId))).toEqual({ ok: true });
  });
});

describe("removing a device with two other devices", () => {
  it("A asks, A2 re-checks and co-signs: A3 is removed by a two-device list, the USK stays", async () => {
    const server = new FakeIdentityServer();
    const { a, a2, a3 } = await threeDevices(server);
    const uskBefore = latest(server, a).list.uskPublic;
    const { request, candidates } = await startRemovalCosign(a.approver, a3.id.own.deviceId);
    expect(candidates).toEqual([a2.id.own.deviceId]);
    const check = await checkRemovalCosign(a2.approver, request);
    expect(check.targetDeviceId).toBe(a3.id.own.deviceId);
    await cosignRemoval({ ...a2.approver, submit: server.accountsApi }, check);

    const last = latest(server, a);
    expect(last.signer.kind).toBe("DSK2");
    expect(last.list.devices.map((d) => d.deviceId).sort()).toEqual([a.id.own.deviceId, a2.id.own.deviceId].sort());
    expect(last.list.removed).toEqual([{ deviceId: a3.id.own.deviceId, reason: "REVOKE" }]);
    expect(last.list.uskPublic).toEqual(uskBefore); // limit: no USK rotation without the recovery code
    expect(validateChain(server.chain(a.id.own.userId))).toEqual({ ok: true });
    expect((await a2.stores.deviceListStore.latest(a.id.own.userId))?.signed.list.version).toBe(last.list.version);
  });

  it("one device alone cannot remove it: the server refuses a one-signature removal list", async () => {
    const server = new FakeIdentityServer();
    const { a, a3 } = await threeDevices(server);
    const prev = latest(server, a);
    const { signListWithDsk, accountKeysOf, buildDeviceList: build } = await import("@/lib/identity/device-list");
    const solo = await signListWithDsk(
      a.hardwareKeys,
      a.id.own.deviceId,
      build({
        prev,
        account: accountKeysOf(prev.list),
        devices: prev.list.devices.filter((d) => d.deviceId !== a3.id.own.deviceId),
        removed: [{ deviceId: a3.id.own.deviceId, reason: "REVOKE" }],
        issuedAt: Date.now(),
      }),
      a.id.own.dskAlias,
    );
    await expect(server.accountsApi.submitDeviceList(a.id.own.userId, { signedDeviceListBase64: bytesToBase64(solo.wire) })).rejects.toThrow(/DSK_CANNOT_REVOKE/);
    expect(latest(server, a).list.devices).toHaveLength(3);
  });

  it("is off unless the account turned it on", async () => {
    const server = new FakeIdentityServer();
    const { a, a3 } = await threeDevices(server, "off");
    expect(latest(server, a).list.policy.removeByDevices).toBe("off");
    await expect(startRemovalCosign(a.approver, a3.id.own.deviceId)).rejects.toMatchObject({ code: "POLICY_REFUSES" });
  });

  it("a request is refused after the policy was switched off again", async () => {
    const server = new FakeIdentityServer();
    const { a, a2, a3 } = await threeDevices(server);
    const { request } = await startRemovalCosign(a.approver, a3.id.own.deviceId);
    await strengthenPolicyWithDsk(sub(server, a2), { ...DEFAULT_POLICY, removeByDevices: "off" });
    await expect(checkRemovalCosign(a2.approver, request)).rejects.toMatchObject({ code: "POLICY_REFUSES" });
  });

  it("refuses: this device, a pending device, an unknown device, and having no third device", async () => {
    const server = new FakeIdentityServer();
    const a = await registered(server);
    const a2 = await secondActive(server, a);
    await changePolicyWithMik(sub(server, a), { ...DEFAULT_POLICY, removeByDevices: "cosign" }, { entropy: a.id.recoveryEntropy.slice() });
    await expect(startRemovalCosign(a.approver, a.id.own.deviceId)).rejects.toMatchObject({ code: "NOT_IN_LIST" });
    await expect(startRemovalCosign(a.approver, crypto.randomUUID())).rejects.toMatchObject({ code: "NOT_IN_LIST" });
    // Only two devices: nobody left to co-sign.
    await expect(startRemovalCosign(a.approver, a2.id.own.deviceId)).rejects.toMatchObject({ code: "NOT_ACTIVE" });
    const b = await newLink(server);
    await approveLinkPending(a.approver, await inspectLink(server.linkSessionsApi, b.started.qr));
    await expect(startRemovalCosign(a.approver, b.started.device.deviceId)).rejects.toMatchObject({ code: "NOT_ACTIVE" });
  });

  it("refuses to remove a device that approved another device still in the list", async () => {
    const server = new FakeIdentityServer();
    const { a, a2, a3 } = await threeDevices(server);
    const b = await newLink(server);
    await approveLinkPending(a.approver, await inspectLink(server.linkSessionsApi, b.started.qr)); // B endorsed by A
    const prev = latest(server, a).list;
    expect(removalByDevicesBlocker(prev, a.id.own.deviceId)).toBe("ENDORSED_OTHERS");
    expect(removalByDevicesBlocker(prev, a3.id.own.deviceId)).toBeNull();
    await expect(startRemovalCosign(a2.approver, a.id.own.deviceId)).rejects.toMatchObject({ code: "POLICY_REFUSES" });
  });

  describe("the co-signing device trusts nothing in the request", () => {
    const tamper = async (mutate: (r: RemovalCosignRequest, ctx: { a: Phone; a2: Phone; a3: Phone }) => RemovalCosignRequest | Promise<RemovalCosignRequest>) => {
      const server = new FakeIdentityServer();
      const t = await threeDevices(server);
      const { request } = await startRemovalCosign(t.a.approver, t.a3.id.own.deviceId);
      return { server, ...t, bad: await mutate(request, t) };
    };

    it("a bit-flipped draft (first signature no longer matches)", async () => {
      const { a2, bad } = await tamper((r) => {
        const body = Uint8Array.from(Buffer.from(r.draftBodyBase64, "base64"));
        body[body.length - 1] = body[body.length - 1]! ^ 1;
        return { ...r, draftBodyBase64: bytesToBase64(body) };
      });
      await expect(checkRemovalCosign(a2.approver, bad)).rejects.toBeInstanceOf(DeviceLinkError);
    });

    it("a request that names another device than the draft removes", async () => {
      const { a2, bad } = await tamper((r, t) => ({ ...r, targetDeviceId: t.a.id.own.deviceId }));
      await expect(checkRemovalCosign(a2.approver, bad)).rejects.toBeInstanceOf(DeviceLinkError);
    });

    it("a request from a device that is not the signer it claims", async () => {
      const { a2, bad } = await tamper((r, t) => ({ ...r, firstDeviceId: t.a3.id.own.deviceId }));
      await expect(checkRemovalCosign(a2.approver, bad)).rejects.toBeInstanceOf(DeviceLinkError);
    });

    it("a request that asks the target itself to co-sign its own removal", async () => {
      const { a3, bad } = await tamper((r) => r);
      await expect(checkRemovalCosign(a3.approver, bad)).rejects.toBeInstanceOf(DeviceLinkError);
    });

    it("the first device cannot approve its own request", async () => {
      const { a, bad } = await tamper((r) => r);
      await expect(checkRemovalCosign(a.approver, bad)).rejects.toBeInstanceOf(DeviceLinkError);
    });

    it("a request that is out of date (the list moved on) is refused", async () => {
      const { server, a, a2, bad } = await tamper((r) => r);
      await strengthenPolicyWithDsk(sub(server, a), { ...DEFAULT_POLICY, removeByDevices: "cosign", pendingWindowHours: 72 });
      await expect(checkRemovalCosign(a2.approver, bad)).rejects.toBeInstanceOf(DeviceLinkError);
    });

    it("a draft that also changes the policy", async () => {
      const server = new FakeIdentityServer();
      const { a, a2, a3 } = await threeDevices(server);
      const { chain } = await verifiedOwnChain(a.approver);
      const prev = chain.at(-1)!;
      const evil = buildDeviceList({
        prev,
        account: { ...prev.list },
        devices: prev.list.devices.filter((d) => d.deviceId !== a3.id.own.deviceId),
        removed: [{ deviceId: a3.id.own.deviceId, reason: "REVOKE" }],
        issuedAt: Date.now(),
        policy: { ...DEFAULT_POLICY, pendingWindowHours: 168, removeByDevices: "cosign" },
      });
      const sig = await a.hardwareKeys.sign(a.approver.own.dskAlias, (await import("@/lib/identity/hash")).listSigMessage(evil.body));
      await expect(
        checkRemovalCosign(a2.approver, {
          requestId: "x",
          targetDeviceId: a3.id.own.deviceId,
          firstDeviceId: a.id.own.deviceId,
          draftBodyBase64: bytesToBase64(evil.body),
          firstSignatureBase64: bytesToBase64(sig),
        }),
      ).rejects.toMatchObject({ code: "BAD_DRAFT" });
    });

    it("a draft that removes a second device as well", async () => {
      const server = new FakeIdentityServer();
      const { a, a2, a3 } = await threeDevices(server);
      const { chain } = await verifiedOwnChain(a.approver);
      const prev = chain.at(-1)!;
      const evil = buildDeviceList({
        prev,
        account: { ...prev.list },
        devices: prev.list.devices.filter((d) => d.deviceId === a.id.own.deviceId),
        removed: [a2.id.own.deviceId, a3.id.own.deviceId].map((deviceId) => ({ deviceId, reason: "REVOKE" as const })),
        issuedAt: Date.now(),
      });
      const sig = await a.hardwareKeys.sign(a.approver.own.dskAlias, (await import("@/lib/identity/hash")).listSigMessage(evil.body));
      await expect(
        checkRemovalCosign(a2.approver, {
          requestId: "x",
          targetDeviceId: a3.id.own.deviceId,
          firstDeviceId: a.id.own.deviceId,
          draftBodyBase64: bytesToBase64(evil.body),
          firstSignatureBase64: bytesToBase64(sig),
        }),
      ).rejects.toMatchObject({ code: "BAD_DRAFT" });
    });
  });

  describe("RemovalCosignService (own-device channel)", () => {
    function wire(server: FakeIdentityServer, phones: Record<string, Phone>, now = () => Date.now()) {
      const svcs: Record<string, RemovalCosignService> = {};
      const sent: { to: string; plaintext: string }[] = [];
      for (const [id, p] of Object.entries(phones)) {
        svcs[id] = new RemovalCosignService({
          accountsApi: server.accountsApi,
          ownIdentityStore: p.stores.ownIdentityStore,
          hardwareKeys: p.hardwareKeys,
          deviceListStore: p.stores.deviceListStore,
          distribute: async ({ recipientDeviceId, plaintext }) => {
            sent.push({ to: recipientDeviceId, plaintext });
          },
          now,
        });
      }
      return { svcs, sent };
    }

    it("request → delivered → shown on the other device → approved → removed", async () => {
      const server = new FakeIdentityServer();
      const { a, a2, a3 } = await threeDevices(server);
      const { svcs, sent } = wire(server, { a, a2, a3 });
      expect(await svcs.a!.request(a3.id.own.deviceId)).toBe(1);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.to).toBe(a2.id.own.deviceId);
      const msg = JSON.parse(sent[0]!.plaintext) as { t: string; request: RemovalCosignRequest };
      expect(msg.t).toBe("gdot.own.remove_cosign.v1");
      await svcs.a2!.receive(msg.request, a.id.own.deviceId);
      expect(svcs.a2!.incoming()).toHaveLength(1);
      await svcs.a2!.approve(msg.request.requestId);
      expect(svcs.a2!.incoming()).toHaveLength(0);
      expect(latest(server, a).list.devices.map((d) => d.deviceId)).not.toContain(a3.id.own.deviceId);
    });

    it("drops a request whose sender is not the signer, a malformed one, and one that does not check out", async () => {
      const server = new FakeIdentityServer();
      const { a, a2, a3 } = await threeDevices(server);
      const { svcs } = wire(server, { a, a2, a3 });
      const { request } = await startRemovalCosign(a.approver, a3.id.own.deviceId);
      await svcs.a2!.receive(request, a3.id.own.deviceId); // wrong sender
      await svcs.a2!.receive({ ...request, requestId: "x".repeat(200) }, a.id.own.deviceId);
      await svcs.a2!.receive({ ...request, draftBodyBase64: "AAAA" }, a.id.own.deviceId);
      await svcs.a2!.receive(null as never, a.id.own.deviceId);
      expect(svcs.a2!.incoming()).toHaveLength(0);
    });

    it("a request expires (5 minutes) and can no longer be approved", async () => {
      const server = new FakeIdentityServer();
      const { a, a2, a3 } = await threeDevices(server);
      let t = Date.now();
      const { svcs } = wire(server, { a, a2, a3 }, () => t);
      const { request } = await startRemovalCosign(a.approver, a3.id.own.deviceId);
      await svcs.a2!.receive(request, a.id.own.deviceId);
      expect(svcs.a2!.incoming()).toHaveLength(1);
      t += 6 * 60_000;
      expect(svcs.a2!.incoming()).toHaveLength(0);
      await expect(svcs.a2!.approve(request.requestId)).rejects.toMatchObject({ code: "BAD_DRAFT" });
      expect(latest(server, a).list.devices).toHaveLength(3);
    });

    it("dismiss forgets it; approve without a request fails; nobody reachable is an error", async () => {
      const server = new FakeIdentityServer();
      const { a, a2, a3 } = await threeDevices(server);
      const { svcs } = wire(server, { a, a2, a3 });
      const { request } = await startRemovalCosign(a.approver, a3.id.own.deviceId);
      await svcs.a2!.receive(request, a.id.own.deviceId);
      svcs.a2!.dismiss(request.requestId);
      await expect(svcs.a2!.approve(request.requestId)).rejects.toBeInstanceOf(DeviceLinkError);
      const failing = new RemovalCosignService({
        accountsApi: server.accountsApi,
        ownIdentityStore: a.stores.ownIdentityStore,
        hardwareKeys: a.hardwareKeys,
        distribute: async () => {
          throw new Error("offline");
        },
      });
      await expect(failing.request(a3.id.own.deviceId)).rejects.toMatchObject({ code: "NOT_ACTIVE" });
    });
  });
});
