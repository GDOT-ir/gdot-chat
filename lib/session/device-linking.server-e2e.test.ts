/**
 * Step 8 QR device linking against the real API + Postgres (server E2E). Every test makes its
 * own fresh accounts; the 48 h wait is skipped with the Testing-only clock hook (server) and the
 * matching client clock offset, both reset after each test.
 *   - pending device gets nothing (1:1 and group) until it activates; then it gets both, the
 *     group sender keys and the account's USK (own-device channel);
 *   - veto: a cancelled device never activates and loses its tokens;
 *   - instant adds: recovery code (MIK) and two devices (DSK2);
 *   - forged approvals are refused; username pre-check.
 */
import { afterEach, describe, expect, inject, it } from "vitest";

import { AccountsApi } from "@/lib/api/accounts-api";
import { ApiClient } from "@/lib/api/api-client";
import { AuthApi } from "@/lib/api/auth-api";
import { ensureConversation } from "@/lib/auth/start-conversation";
import { base64ToBytes, bytesToBase64 } from "@/lib/crypto/encoding";
import { decodeSignedDeviceList } from "@/lib/identity/codec";
import { approveLinkPending, inspectLink, startLink, vetoDevice } from "@/lib/identity/device-linking";
import { HardwareKeys } from "@/lib/identity/hardware-keys";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import { LibSignalAdapter } from "@/lib/crypto/libsignal-adapter";
import { MemoryAuthStore } from "@/lib/session/memory-auth-store";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";
import { createPhoneStores } from "@/lib/test/memory-phone";
import {
  approverDepsOf,
  createClientStack,
  e2eClock,
  pumpAll,
  setE2eClockOffset,
  type ClientStack,
} from "@/lib/test/server-e2e/client-stack";

const T = 180_000;
const H48 = 48 * 3600_000;
const apiUrl = () => inject("apiUrl");

afterEach(async () => {
  await setE2eClockOffset(apiUrl(), 0);
});

async function befriend(...stacks: ClientStack[]) {
  for (const a of stacks)
    for (const b of stacks)
      if (a !== b && a.userId !== b.userId)
        await ensureConversation({ conversationStore: a.conversationStore, peerUserId: b.userId, peerUsername: b.username, peerDeviceId: b.deviceId });
}

async function sendDirect(from: ClientStack, to: ClientStack, text: string) {
  const conv = await ensureConversation({ conversationStore: from.conversationStore, peerUserId: to.userId, peerUsername: to.username, peerDeviceId: to.deviceId });
  await from.syncService.sendOutgoing(conv.id, text);
}

const incomingTexts = (s: ClientStack) =>
  [...s.messageStore.messages.values()].filter((m) => m.direction === "incoming").map((m) => m.plaintext);

async function groupOf(creator: ClientStack, members: ClientStack[]) {
  const group = await creator.groupsApi.create({ memberUserIds: members.map((m) => m.userId) });
  await creator.groupSyncService.syncGroup(group.id, group);
  for (const m of members) await m.syncService.syncGroups();
  await pumpAll([creator, ...members]);
  return group.id;
}

async function statusOf(p: Promise<unknown>): Promise<number> {
  try {
    await p;
    return 200;
  } catch (e) {
    return (e as { status?: number }).status ?? -1;
  }
}

describe("QR device linking (server E2E)", () => {
  it(
    "pending device gets nothing (1:1 + group) for 48 h; after activation it gets both, the group keys and the USK",
    async () => {
      const alice = await createClientStack("alice");
      const carol = await createClientStack("carol");
      await befriend(alice, carol);
      const groupId = await groupOf(alice, [carol]);
      const warm = `warm ${crypto.randomUUID()}`;
      await carol.syncService.sendGroupOutgoing(groupId, warm);
      await pumpAll([alice, carol]);
      expect(alice.groupTexts(groupId)).toContain(warm);

      const phone = await createClientStack("alicephone", { qrLinkFrom: { from: alice, mode: "pending" } });
      expect(phone.userId).toBe(alice.userId);
      expect(phone.linked?.state).toBe("PENDING");
      expect(phone.linked!.activatesAt!).toBeGreaterThan(Date.now() + H48 - 120_000);
      expect((await phone.stores.ownIdentityStore.get())!.uskPrivateWrapped.length).toBe(0);
      // Alice's contacts came along in the sealed approval: Carol is a chat, not a stranger.
      expect((await phone.conversationStore.getByPeer(carol.userId))?.peerUsername).toBe(carol.username);

      // Alice's devices see it as pending (veto banner); nobody else can see it.
      await alice.deviceLinkService.refresh();
      expect(alice.deviceLinkService.store.getState().pendingOthers.map((d) => d.deviceId)).toEqual([phone.deviceId]);
      expect(await carol.verifiedDeviceIds(alice.userId)).not.toContain(phone.deviceId);

      const t1 = `1:1 while pending ${crypto.randomUUID()}`;
      const g1 = `group while pending ${crypto.randomUUID()}`;
      await sendDirect(carol, alice, t1);
      await carol.syncService.sendGroupOutgoing(groupId, g1);
      await pumpAll([alice, carol]);
      expect(incomingTexts(alice)).toEqual(expect.arrayContaining([t1]));
      expect(alice.groupTexts(groupId)).toContain(g1);
      const pendingInbox = await phone.messagesApi.getPending().catch((e) => e);
      expect(Array.isArray(pendingInbox) ? pendingInbox.length : (pendingInbox as { status: number }).status).toSatisfy(
        (v: number) => v === 0 || v === 403,
      );
      expect(phone.messageStore.messages.size).toBe(0);
      expect(await phone.senderKeyStore.get(groupId, carol.userId, carol.deviceId, 0).catch(() => null)).toBeNull();

      // SEC-26: calling replenish while pending is a benign no-op (never hits PUT /v1/devices/{id}/prekeys).
      await expect(phone.signalService.replenishLocalPreKeysIfNeeded()).resolves.toBeUndefined();

      // 48 h later (server + client clocks).
      await setE2eClockOffset(apiUrl(), H48 + 120_000);
      await phone.deviceLinkService.refresh();
      expect(phone.deviceLinkService.store.getState().thisDevice?.state).toBe("ACTIVE");
      expect(await carol.verifiedDeviceIds(alice.userId)).toContain(phone.deviceId);
      // Activation uploaded fresh prekeys including Kyber-1024 PQXDH keys.
      const activatedBundle = await carol.devicesApi.getPreKeyBundle(phone.userId, phone.deviceId);
      expect(activatedBundle.kyberPreKey).toBeTruthy();
      await pumpAll([alice, phone, carol]);
      // USK arrived over the own-device Signal channel → device names readable.
      expect((await phone.stores.ownIdentityStore.get())!.uskPrivateWrapped.length).toBeGreaterThan(0);
      await phone.deviceLinkService.refresh();
      expect(phone.deviceLinkService.store.getState().hasUsk).toBe(true);
      expect(phone.deviceLinkService.store.getState().devices.every((d) => typeof d.name === "string")).toBe(true);

      const t2 = `1:1 after ${crypto.randomUUID()}`;
      const g2 = `group after ${crypto.randomUUID()}`;
      await sendDirect(carol, alice, t2);
      await carol.syncService.sendGroupOutgoing(groupId, g2);
      await pumpAll([alice, phone, carol]);
      expect(incomingTexts(phone)).toContain(t2);
      expect(phone.groupTexts(groupId)).toContain(g2);
      expect(incomingTexts(phone)).not.toContain(t1); // nothing from the pending period
      expect(phone.groupTexts(groupId)).not.toContain(g1);

      const g3 = `from phone ${crypto.randomUUID()}`;
      const t3 = `phone 1:1 ${crypto.randomUUID()}`;
      await phone.syncService.sendGroupOutgoing(groupId, g3);
      await sendDirect(phone, carol, t3);
      await pumpAll([alice, phone, carol]);
      expect(carol.groupTexts(groupId)).toContain(g3);
      // Phase 3 round 1: a group message from our other device is OUR message (outgoing) here.
      expect(alice.groupOwnTexts(groupId)).toContain(g3);
      expect(alice.groupTexts(groupId)).not.toContain(g3);
      expect(incomingTexts(carol)).toContain(t3);
      expect(await phone.inbound.listMessageRequests()).toHaveLength(0);
    },
    T,
  );

  it(
    "veto: a cancelled device never activates, is never visible and loses its tokens",
    async () => {
      const alice = await createClientStack("vetoa");
      const carol = await createClientStack("vetoc");
      await befriend(alice, carol);
      const groupId = await groupOf(alice, [carol]);
      const tab = await createClientStack("vetotab", { qrLinkFrom: { from: alice, mode: "pending" } });
      expect(tab.linked?.state).toBe("PENDING");

      await vetoDevice({ ...(await approverDepsOf(alice)), submit: alice.accountsApi }, tab.deviceId);
      const last = (await alice.accountsApi.getDeviceLists(alice.userId, 1)).at(-1)!;
      const list = decodeSignedDeviceList(base64ToBytes(last.signedDeviceListBase64)).list;
      expect(list.devices.map((d) => d.deviceId)).not.toContain(tab.deviceId);
      expect(list.removed).toContainEqual({ deviceId: tab.deviceId, reason: "VETO" });

      await setE2eClockOffset(apiUrl(), H48 + 120_000);
      expect(await carol.verifiedDeviceIds(alice.userId)).not.toContain(tab.deviceId);
      await sendDirect(carol, alice, `after veto ${crypto.randomUUID()}`);
      await carol.syncService.sendGroupOutgoing(groupId, `group after veto ${crypto.randomUUID()}`);
      await pumpAll([alice, carol]);
      expect(await statusOf(tab.messagesApi.getPending())).toBeGreaterThanOrEqual(401);
      const refresh = (await tab.authStore.getRefreshToken())!;
      expect(await statusOf(new AuthApi(new ApiClient(new MemoryAuthStore(), apiUrl())).refresh(refresh))).toSatisfy((v: number) => v === 400 || v === 401);
      expect(tab.messageStore.messages.size).toBe(0);
    },
    T,
  );

  it(
    "instant add with the recovery code: ACTIVE at once with the USK; 1:1 and group work right away",
    async () => {
      const alice = await createClientStack("mika");
      const carol = await createClientStack("mikc");
      await befriend(alice, carol);
      const groupId = await groupOf(alice, [carol]);
      const phone = await createClientStack("mikphone", { qrLinkFrom: { from: alice, mode: "mik" } });
      expect(phone.linked?.state).toBe("ACTIVE");
      expect((await phone.stores.ownIdentityStore.get())!.uskPrivateWrapped.length).toBeGreaterThan(0);
      await phone.deviceLinkService.refresh(); // group catch-up
      await pumpAll([alice, phone, carol]);
      const t = `mik 1:1 ${crypto.randomUUID()}`;
      const g = `mik group ${crypto.randomUUID()}`;
      await sendDirect(carol, alice, t);
      await carol.syncService.sendGroupOutgoing(groupId, g);
      await pumpAll([alice, phone, carol]);
      expect(incomingTexts(phone)).toContain(t);
      expect(phone.groupTexts(groupId)).toContain(g);
      const g2 = `mik phone → group ${crypto.randomUUID()}`;
      await phone.syncService.sendGroupOutgoing(groupId, g2);
      await pumpAll([alice, phone, carol]);
      expect(carol.groupTexts(groupId)).toContain(g2);
    },
    T,
  );

  it(
    "instant add by two devices: the stored list is DSK2 and the new device is ACTIVE (1:1 + group)",
    async () => {
      const alice = await createClientStack("dsk2a");
      const carol = await createClientStack("dsk2c");
      await befriend(alice, carol);
      const groupId = await groupOf(alice, [carol]);
      const second = await createClientStack("dsk2b", { qrLinkFrom: { from: alice, mode: "mik" } });
      const tab = await createClientStack("dsk2tab", { qrLinkFrom: { from: alice, mode: "cosign", cosigner: second } });
      expect(tab.linked?.state).toBe("ACTIVE");
      expect((await tab.stores.ownIdentityStore.get())!.uskPrivateWrapped.length).toBeGreaterThan(0);
      const last = (await alice.accountsApi.getDeviceLists(alice.userId, 1)).at(-1)!;
      const signed = decodeSignedDeviceList(base64ToBytes(last.signedDeviceListBase64));
      expect(signed.signer.kind).toBe("DSK2");
      expect(signed.list.devices.map((d) => d.deviceId)).toEqual(expect.arrayContaining([alice.deviceId, second.deviceId, tab.deviceId]));

      await tab.deviceLinkService.refresh();
      await second.deviceLinkService.refresh();
      await pumpAll([alice, second, tab, carol]);
      const t = `dsk2 1:1 ${crypto.randomUUID()}`;
      const g = `dsk2 group ${crypto.randomUUID()}`;
      await sendDirect(carol, alice, t);
      await carol.syncService.sendGroupOutgoing(groupId, g);
      await pumpAll([alice, second, tab, carol]);
      for (const dev of [second, tab])
        expect({ dev: dev.label, reqs: (await dev.inbound.listMessageRequests()).map((r) => ({ kind: r.kind, from: r.senderUserId === carol.userId ? "carol" : r.senderUserId === alice.userId ? "self" : "other", dev: r.senderDeviceId })) }).toEqual({ dev: dev.label, reqs: [] });
      for (const dev of [alice, second, tab]) {
        expect({ dev: dev.label, texts: incomingTexts(dev) }).toEqual({ dev: dev.label, texts: expect.arrayContaining([t]) });
        expect(dev.groupTexts(groupId)).toContain(g);
      }
    },
    T,
  );

  it(
    "forged approvals are refused: tampered signature, and another account approving",
    async () => {
      const alice = await createClientStack("forga");
      const mallory = await createClientStack("forgm");
      const stores = createPhoneStores();
      const hw = new HardwareKeys({ native: new MemoryNativeKeyBackend("STRONGBOX"), software: new SoftwareKeyBackend(new MemorySecretStorage()) });
      const anon = new ApiClient(new MemoryAuthStore(), apiUrl());
      const { LinkSessionsApi } = await import("@/lib/api/link-sessions-api");
      const started = await startLink({
        linkApi: new LinkSessionsApi(anon),
        engine: new LibSignalAdapter(stores.identityStore, stores.cryptoKeyStore, stores.sessionStore),
        hardwareKeys: hw,
        deviceName: "forged",
        otkCount: 5,
      });
      const scanned = await inspectLink(alice.linkSessionsApi, started.qr);
      const deps = await approverDepsOf(alice);
      // Tampered list signature (flip one byte of the wire format's tail).
      const tampering = {
        ...deps,
        linkApi: {
          ...deps.linkApi,
          approve: (linkId: string, body: { secretBase64: string; signedDeviceListBase64: string; approvalCiphertextBase64: string }) => {
            const wire = base64ToBytes(body.signedDeviceListBase64);
            wire[wire.length - 1] = wire[wire.length - 1]! ^ 0x01;
            return alice.linkSessionsApi.approve(linkId, { ...body, signedDeviceListBase64: bytesToBase64(wire) });
          },
        },
        deviceListStore: undefined,
      };
      expect(await statusOf(approveLinkPending(tampering, scanned))).toBe(400);
      // Mallory (another account) cannot approve with Alice's list, nor add it to hers with Alice's QR secret twice.
      const mdeps = await approverDepsOf(mallory);
      const mScanned = await inspectLink(mallory.linkSessionsApi, started.qr);
      expect(await statusOf(approveLinkPending({ ...mdeps, linkApi: { ...mdeps.linkApi, approve: (id, b) => alice.linkSessionsApi.approve(id, b) } }, mScanned))).toBeGreaterThanOrEqual(400);
      // Nothing was approved: Alice's list is unchanged and the session is still waiting.
      const lists = await alice.accountsApi.getDeviceLists(alice.userId, 1);
      expect(lists).toHaveLength(1);
      const r = await new LinkSessionsApi(anon).result(started.linkId, bytesToBase64(started.secret));
      expect(r.status).toBe("waiting");
    },
    T,
  );

  it(
    "username pre-check: taken / available / invalid, anonymously",
    async () => {
      const alice = await createClientStack("unamea");
      const api = new AccountsApi(new ApiClient(new MemoryAuthStore(), apiUrl()));
      expect(await api.usernameAvailable(alice.username.toUpperCase())).toMatchObject({ available: false, reason: "taken" });
      const free = `free${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
      expect(await api.usernameAvailable(free)).toMatchObject({ available: true, reason: null });
      expect(await api.usernameAvailable("   ")).toMatchObject({ available: false, reason: "invalid" });
      expect(await api.usernameAvailable("x".repeat(40))).toMatchObject({ available: false, reason: "invalid" });
      expect(e2eClock.offsetMs).toBe(0);
    },
    T,
  );
});
