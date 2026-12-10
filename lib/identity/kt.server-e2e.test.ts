/**
 * Server E2E (Phase 1 steps 4-5): MIK accounts with signed device lists through the real API,
 * every accepted list provably in the key-transparency log (verified on a client against the
 * pinned KT key), and a split-view (forked) log detected by head gossip in 1:1 AND group chats.
 * Every account / stack is fresh; the fork hook only affects the viewers it names.
 */
import { p256 } from "@noble/curves/nist.js";
import { describe, expect, inject, it } from "vitest";

import { ApiClient } from "@/lib/api/api-client";
import { CLIENT_VERSION, CLIENT_VERSION_HEADER } from "@/lib/config";
import type { DeviceBundlePayload } from "@/lib/api/accounts-api";
import { AccountsApi } from "@/lib/api/accounts-api";
import { ensureConversation } from "@/lib/auth/start-conversation";
import { base64ToBytes, bytesToBase64 } from "@/lib/crypto/encoding";
import { ensureSignalInitialized } from "@/lib/crypto/init-signal";
import { LibSignalAdapter } from "@/lib/crypto/libsignal-adapter";
import { encodeDeviceList, encodeSignedDeviceList } from "@/lib/identity/codec";
import { dskCertMessage, listHash, listSigMessage, uskCertMessage } from "@/lib/identity/hash";
import { ed25519PublicFromSeed, signEd25519, signP256Software, p256PublicFromPrivate } from "@/lib/identity/signatures";
import { DEFAULT_POLICY, type DeviceEntry, type DeviceList } from "@/lib/identity/types";
import { MemoryAuthStore } from "@/lib/session/memory-auth-store";
import { createClientStack, pumpAll, type ClientStack } from "@/lib/test/server-e2e/client-stack";
import { createPhoneStores } from "@/lib/test/memory-phone";

const T = 120_000;
const rnd = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const ktKey = () => base64ToBytes(inject("ktPublicKeyBase64"));

/** A new phone for a MIK account: real libsignal identity + bundle, software DSK. */
async function newPhone() {
  await ensureSignalInitialized();
  const stores = createPhoneStores();
  const engine = new LibSignalAdapter(stores.identityStore, stores.cryptoKeyStore, stores.sessionStore);
  const id = await engine.generateIdentityKeyPair();
  const spk = await engine.generateSignedPreKey(id, 1);
  const otks = await engine.generatePreKeys(1, 5);
  let dsk = rnd(32);
  while (!p256.utils.isValidPrivateKey(dsk)) dsk = rnd(32);
  const deviceId = crypto.randomUUID();
  const bundle: DeviceBundlePayload = {
    deviceId,
    registrationId: await engine.generateRegistrationId(),
    signedPreKey: { keyId: spk.keyId, publicKeyBase64: bytesToBase64(spk.publicKey), signatureBase64: bytesToBase64(spk.signature) },
    oneTimePreKeys: otks.map((k) => ({ keyId: k.keyId, publicKeyBase64: bytesToBase64(k.publicKey) })),
  };
  return { deviceId, identityKey: id.publicKey, dsk, dskPublic: p256PublicFromPrivate(dsk), bundle };
}
type Phone = Awaited<ReturnType<typeof newPhone>>;

/** A MIK account owner building and signing its own device lists (client side of step 4). */
function newAccount() {
  const accountId = crypto.randomUUID();
  const mik = rnd(32);
  const usk = rnd(32);
  let prevBody: Uint8Array | null = null;
  let lastIssued = 0;
  const entry = (p: Phone, addedInVersion: number): DeviceEntry => ({
    deviceId: p.deviceId,
    identityKey: p.identityKey,
    dskPublic: p.dskPublic,
    dskCert: {
      kind: "MIK",
      sig: signEd25519(mik, dskCertMessage({ accountId, deviceId: p.deviceId, dskPublic: p.dskPublic, identityKey: p.identityKey, hwLevel: "STRONGBOX" })),
    },
    hwLevel: "STRONGBOX",
    state: "ACTIVE",
    addedInVersion,
    activatesAt: null,
    encName: rnd(24),
  });
  return {
    accountId,
    entry,
    /** MIK-signed list `version` with `devices`; returns the wire bytes + hash + issuedAt. */
    sign(version: number, devices: DeviceEntry[], commit = true) {
      lastIssued = Math.max(Date.now(), lastIssued + 1);
      const list: DeviceList = {
        accountId,
        version,
        prevHash: prevBody ? listHash(prevBody) : new Uint8Array(32),
        issuedAt: lastIssued,
        mikPublic: ed25519PublicFromSeed(mik),
        uskPublic: ed25519PublicFromSeed(usk),
        uskCertSig: signEd25519(mik, uskCertMessage(accountId, ed25519PublicFromSeed(usk))),
        policy: DEFAULT_POLICY,
        devices,
        removed: [],
      };
      const body = encodeDeviceList(list);
      if (commit) prevBody = body;
      return {
        b64: bytesToBase64(encodeSignedDeviceList(body, { kind: "MIK" }, [signEd25519(mik, listSigMessage(body))])),
        hash: listHash(body),
        issuedAt: list.issuedAt,
      };
    },
    /** A forged list signed by the DSK of a device (not allowed to add an ACTIVE device). */
    signWithDsk(version: number, devices: DeviceEntry[], by: Phone) {
      const list: DeviceList = {
        accountId,
        version,
        prevHash: listHash(prevBody!),
        issuedAt: Date.now(),
        mikPublic: ed25519PublicFromSeed(mik),
        uskPublic: ed25519PublicFromSeed(usk),
        uskCertSig: signEd25519(mik, uskCertMessage(accountId, ed25519PublicFromSeed(usk))),
        policy: DEFAULT_POLICY,
        devices,
        removed: [],
      };
      const body = encodeDeviceList(list);
      return bytesToBase64(
        encodeSignedDeviceList(body, { kind: "DSK", deviceId: by.deviceId }, [signP256Software(by.dsk, listSigMessage(body))]),
      );
    },
  };
}

const anonymousAccounts = () => new AccountsApi(new ApiClient(new MemoryAuthStore()));

async function sendDirect(from: ClientStack, to: ClientStack, text: string) {
  const conv = await ensureConversation({
    conversationStore: from.conversationStore,
    peerUserId: to.userId,
    peerUsername: to.username,
    peerDeviceId: to.deviceId,
  });
  await from.syncService.sendOutgoing(conv.id, text);
}

async function befriend(...stacks: ClientStack[]) {
  for (const a of stacks)
    for (const b of stacks)
      if (a !== b)
        await ensureConversation({
          conversationStore: a.conversationStore,
          peerUserId: b.userId,
          peerUsername: b.username,
          peerDeviceId: b.deviceId,
        });
}

/** Testing-only hook (Testing env + GDOT_TEST_HOOKS=1): serve each viewer its own split view of the log. */
async function forkKtLog(viewers: ClientStack[], undo = false) {
  const res = await fetch(`${inject("apiUrl")}/test-hooks/kt/${undo ? "unfork" : "fork"}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", [CLIENT_VERSION_HEADER]: CLIENT_VERSION },
    body: JSON.stringify({ viewerUserIds: viewers.map((v) => v.userId) }),
  });
  expect(res.status).toBe(204);
}

describe("signed device lists + key transparency (server E2E)", () => {
  it(
    "MIK account registration and a device-list update are accepted and provably in the KT log",
    async () => {
      expect(inject("ktPublicKeyBase64")).not.toBe("");
      const viewer = await createClientStack("ktview", { ktPublicKey: ktKey() });
      // The server's convenience endpoint serves the same key the client pinned out of band.
      const pk = await fetch(`${inject("apiUrl")}/kt/public-key`, { headers: { [CLIENT_VERSION_HEADER]: CLIENT_VERSION } }).then((r) => r.json());
      expect(pk.publicKeyBase64).toBe(inject("ktPublicKeyBase64"));

      const acct = newAccount();
      const phoneA = await newPhone();
      expect(phoneA.identityKey).toHaveLength(33);
      const v1 = acct.sign(1, [acct.entry(phoneA, 1)]);
      const created = await anonymousAccounts().createAccount({
        username: `mik${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`,
        signedDeviceListBase64: v1.b64,
        device: phoneA.bundle,
      });
      expect(created).toMatchObject({ userId: acct.accountId, deviceId: phoneA.deviceId, deviceListVersion: 1 });
      expect(base64ToBytes(created.listHashBase64)).toEqual(v1.hash);
      expect(await viewer.ktVerifier.verifyInclusion(acct.accountId, 1, v1.hash, v1.issuedAt)).toBe(true);

      // v2 adds a second phone (MIK-signed, so it is ACTIVE at once) with its Signal bundle.
      const phoneB = await newPhone();
      const v2 = acct.sign(2, [acct.entry(phoneA, 1), acct.entry(phoneB, 2)]);
      const sub = await anonymousAccounts().submitDeviceList(acct.accountId, {
        signedDeviceListBase64: v2.b64,
        addedDevices: [phoneB.bundle],
      });
      expect(sub.version).toBe(2);
      expect(await viewer.ktVerifier.verifyInclusion(acct.accountId, 2, v2.hash, v2.issuedAt)).toBe(true);
      expect(await viewer.ktVerifier.verifyInclusion(acct.accountId, 1, v1.hash, v1.issuedAt)).toBe(true);
      // A wrong hash for a logged version is NOT proven (and raises an alert).
      expect(await viewer.ktVerifier.verifyInclusion(acct.accountId, 2, rnd(32), v2.issuedAt)).toBe(false);
      expect(viewer.identityAlerts.list("kt_inclusion_failed")).toHaveLength(1);

      // Other users see the chain; both new devices are reachable for Signal sessions.
      const lists = await viewer.accountsApi.getDeviceLists(acct.accountId);
      expect(lists.map((l) => l.version)).toEqual([1, 2]);
      expect(base64ToBytes(lists[1]!.listHashBase64)).toEqual(v2.hash);
      expect(await viewer.verifiedDeviceIds(acct.accountId)).toEqual([phoneA.deviceId, phoneB.deviceId].sort());

      // Replays and forgeries are refused and never logged.
      await expect(
        anonymousAccounts().submitDeviceList(acct.accountId, { signedDeviceListBase64: v2.b64, addedDevices: [phoneB.bundle] }),
      ).rejects.toMatchObject({ status: 409 });
      const phoneC = await newPhone();
      const forged = acct.signWithDsk(3, [acct.entry(phoneA, 1), acct.entry(phoneB, 2), acct.entry(phoneC, 3)], phoneA);
      await expect(
        anonymousAccounts().submitDeviceList(acct.accountId, { signedDeviceListBase64: forged, addedDevices: [phoneC.bundle] }),
      ).rejects.toMatchObject({ status: 400 });
      const head = await viewer.ktApi.getHead();
      await expect(viewer.ktApi.getInclusion(acct.accountId, 3, head.treeSize)).rejects.toMatchObject({ status: 404 });
      expect(viewer.identityAlerts.list("kt_fork")).toHaveLength(0);
    },
    T,
  );

  it(
    "a forked (split-view) KT log is detected through head gossip in 1:1 and in group chats",
    async () => {
      const key = ktKey();
      const alice = await createClientStack("ktalice", { ktPublicKey: key });
      const bob = await createClientStack("ktbob", { ktPublicKey: key });
      const carol = await createClientStack("ktcarol", { ktPublicKey: key });
      const dave = await createClientStack("ktdave", { ktPublicKey: key });
      await befriend(alice, bob, carol, dave);

      // Honest log first: gossip in both kinds of chat raises nothing.
      for (const s of [alice, bob, carol, dave]) expect(await s.ktVerifier.refreshHead()).toBe("ok");
      const honest = `honest ${crypto.randomUUID()}`;
      await sendDirect(alice, bob, honest);
      await pumpAll([alice, bob]);
      expect(bob.messageStore.messages.size).toBeGreaterThan(0);
      for (const s of [alice, bob]) expect(s.identityAlerts.list("kt_fork")).toHaveLength(0);

      // The server now shows alice/bob (1:1) and carol/dave (group) different logs.
      await forkKtLog([alice, bob, carol, dave]);
      try {
        for (const s of [alice, bob, carol, dave]) expect(await s.ktVerifier.refreshHead()).toBe("ok"); // each view is self-consistent
        expect(alice.ktVerifier.cachedHead()!.root).not.toEqual(bob.ktVerifier.cachedHead()!.root);

        // 1:1 both ways: each side sees the other's signed head disagree with its own.
        await sendDirect(alice, bob, `a→b ${crypto.randomUUID()}`);
        await pumpAll([alice, bob]);
        await sendDirect(bob, alice, `b→a ${crypto.randomUUID()}`);
        await pumpAll([alice, bob]);
        expect(bob.identityAlerts.list("kt_fork").length).toBeGreaterThan(0);
        expect(alice.identityAlerts.list("kt_fork").length).toBeGreaterThan(0);
        expect(bob.identityAlerts.list("kt_fork")[0]!.source?.userId).toBe(alice.userId);

        // Group parity: carol and dave only share a group.
        const group = await carol.groupsApi.create({ memberUserIds: [dave.userId] });
        await carol.groupSyncService.syncGroup(group.id, group);
        await dave.syncService.syncGroups();
        await pumpAll([carol, dave]);
        const g = `group ${crypto.randomUUID()}`;
        await carol.syncService.sendGroupOutgoing(group.id, g);
        await pumpAll([carol, dave]);
        expect(dave.groupTexts(group.id)).toContain(g); // the message itself still arrives (text extracted from the payload)
        await dave.syncService.sendGroupOutgoing(group.id, `group back ${crypto.randomUUID()}`);
        await pumpAll([carol, dave]);
        expect(dave.identityAlerts.list("kt_fork").length).toBeGreaterThan(0);
        expect(carol.identityAlerts.list("kt_fork").length).toBeGreaterThan(0);
      } finally {
        await forkKtLog([alice, bob, carol, dave], true);
      }
    },
    T,
  );

  it(
    "with the flag/key off on a client, nothing is gossiped and plain group text stays plain",
    async () => {
      const a = await createClientStack("ktoffa");
      const b = await createClientStack("ktoffb");
      await befriend(a, b);
      expect(a.ktVerifier.enabled).toBe(false);
      expect(await a.ktVerifier.refreshHead()).toBe("disabled");
      const group = await a.groupsApi.create({ memberUserIds: [b.userId] });
      await a.groupSyncService.syncGroup(group.id, group);
      await b.syncService.syncGroups();
      await pumpAll([a, b]);
      const g = `plain ${crypto.randomUUID()}`;
      await a.syncService.sendGroupOutgoing(group.id, g);
      await pumpAll([a, b]);
      expect(b.groupTexts(group.id)).toEqual([g]);
      expect(b.identityAlerts.list()).toHaveLength(0);
    },
    T,
  );
});
