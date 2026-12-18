/**
 * Round 7 Phase 7b (Option 3) — Full libsignal 1:1 PQXDH + Group Sender Keys + Sealed Sender + 0.4.0 Cutover (server E2E).
 */
import { describe, expect, it } from "vitest";
import { SealedSenderApi } from "@/lib/api/sealed-sender-api";
import { InMemorySealedSenderStore, SealedSenderService } from "@/lib/session/sealed-sender-service";
import { createClientStack, pumpAll } from "@/lib/test/server-e2e/client-stack";

const API_BASE = (process.env.EXPO_PUBLIC_API_URL || "http://127.0.0.1:5066/v1").replace(/\/v1\/?$/, "");

async function fetchServerInfo() {
  const res = await fetch(API_BASE + "/v1/server/info", { headers: { "X-Gdot-Client": "0.4.0" } });
  expect(res.status).toBe(200);
  return (await res.json()) as {
    serverId: string;
    minClientVersion: string;
    sealedSender: boolean;
    senderCertPublicKey: string | null;
    libSignalTrustRootPublicKey: string | null;
  };
}

function wireSealedSender(
  stack: Awaited<ReturnType<typeof createClientStack>>,
  info: { serverId: string; senderCertPublicKey: string | null; libSignalTrustRootPublicKey: string | null },
) {
  const api = new SealedSenderApi(stack.apiClient);
  const svc = new SealedSenderService({
    api,
    store: new InMemorySealedSenderStore(),
    libSignal: { provider: stack.engine.provider, stores: stack.engine.stores },
    getServerConfig: () => ({
      serverId: info.serverId,
      senderCertPublicKey: info.senderCertPublicKey,
      libSignalTrustRootPublicKey: info.libSignalTrustRootPublicKey,
    }),
    getLocalIdentity: async () => {
      const local = await stack.stores.identityStore.getLocalIdentity();
      const priv = await stack.cryptoKeyStore.getIdentityPrivateKey();
      if (!local || !priv) return null;
      return {
        userId: local.userId,
        deviceId: local.deviceId,
        identityPublicKey: local.identityKeyPublic,
        identityPrivateKey: priv,
      };
    },
    lookupVerifiedDevice: async (userId, deviceId) => {
      try {
        const identityKey = await stack.peerDirectory.requireSendable(userId, deviceId);
        return { active: true, identityKey };
      } catch {
        return null;
      }
    },
  });
  stack.syncService.setSealedSender(svc);
  stack.groupSenderKeyService.setSealedSender(svc, async (groupId: string) => {
    const members = await stack.stores.groupStore.listMembers(groupId, true);
    const targets: { userId: string; deviceId: string }[] = [];
    for (const m of members) {
      const devs = await stack.peerDirectory.sendableDevices(m.userId);
      for (const d of devs) targets.push({ userId: m.userId, deviceId: d.deviceId });
    }
    return targets;
  });
  return svc;
}

describe("Round 7b Option 3: Full libsignal 1:1 + Group Sender Keys + Sealed Sender + 0.4.0 Cutover (server E2E)", () => {
  it("enforces 0.4.0 minimum client version (426 for 0.3.0) while keeping /v1/updates/* exempt", async () => {
    const info = await fetchServerInfo();
    expect(info.minClientVersion).toBe("0.4.0");
    expect(info.libSignalTrustRootPublicKey).toBeTruthy();

    const oldRes = await fetch(API_BASE + "/v1/groups", { headers: { "X-Gdot-Client": "0.3.0" } });
    expect(oldRes.status).toBe(426);
    const body = (await oldRes.json()) as { error: string; minVersion: string };
    expect(body.error).toBe("UPGRADE_REQUIRED");
    expect(body.minVersion).toBe("0.4.0");

    // /v1/updates/* remains exempt so older phones can still download the 0.4.0 APK.
    const updRes = await fetch(API_BASE + "/v1/updates/manifest", { headers: { "X-Gdot-Client": "0.3.0" } });
    expect(updRes.status).not.toBe(426);
  });

  it("completes 1:1 PQXDH + Double Ratchet + libsignal Sealed Sender with identical 60-digit safety numbers", async () => {
    const info = await fetchServerInfo();
    const alice = await createClientStack("r7b_1to1_a");
    const bob = await createClientStack("r7b_1to1_b");
    try {
      const aliceSealed = wireSealedSender(alice, info);
      const bobSealed = wireSealedSender(bob, info);
      await aliceSealed.ensureRegistered();
      await bobSealed.ensureRegistered();

      // Exchange delivery access keys (contacts-only default).
      await aliceSealed.rememberPeerDeliveryKey(bob.deviceId, await bobSealed.getOwnDeliveryKeyBase64());
      await bobSealed.rememberPeerDeliveryKey(alice.deviceId, await aliceSealed.getOwnDeliveryKeyBase64());

      // Create 1:1 conversations on both phones.
      const aliceConv = {
        id: "conv-" + bob.userId,
        peerUserId: bob.userId,
        peerUsername: bob.username,
        peerDeviceId: bob.deviceId,
        lastMessagePreview: "",
        lastMessageAt: 0,
        unreadCount: 0,
      };
      const bobConv = {
        id: "conv-" + alice.userId,
        peerUserId: alice.userId,
        peerUsername: alice.username,
        peerDeviceId: alice.deviceId,
        lastMessagePreview: "",
        lastMessageAt: 0,
        unreadCount: 0,
      };
      await alice.stores.conversationStore.upsert(aliceConv);
      await bob.stores.conversationStore.upsert(bobConv);

      // Alice sends a sealed PQXDH 1:1 message to Bob.
      const msg1 = "hello-pqxdh-sealed-" + crypto.randomUUID().slice(0, 8);
      await alice.syncService.sendOutgoing(aliceConv.id, msg1);

      // Verify raw pending envelope on server has sealed=true and null sender.
      const rawPending = await bob.messagesApi.getPending(10);
      expect(rawPending.length).toBe(1);
      expect(rawPending[0]!.sealed).toBe(true);
      expect(rawPending[0]!.senderDeviceId).toBeNull();
      expect(rawPending[0]!.senderUserId).toBeNull();

      // Bob pulls & decrypts via libsignal Sealed Sender.
      await bob.syncService.pullPending();
      const bobMsgs = await bob.stores.messageStore.listByConversation(bobConv.id, 20);
      expect(bobMsgs.some((m) => m.plaintext === msg1)).toBe(true);

      // Bob replies over sealed Double Ratchet.
      const msg2 = "reply-sealed-ratchet-" + crypto.randomUUID().slice(0, 8);
      await bob.syncService.sendOutgoing(bobConv.id, msg2);
      await alice.syncService.pullPending();
      const aliceMsgs = await alice.stores.messageStore.listByConversation(aliceConv.id, 20);
      expect(aliceMsgs.some((m) => m.plaintext === msg2)).toBe(true);

      // Verify 60-digit safety numbers are identical on both devices.
      const aliceSn = await alice.signalService.getSafetyNumber(bob.userId, bob.deviceId);
      const bobSn = await bob.signalService.getSafetyNumber(alice.userId, alice.deviceId);
      expect(aliceSn).toBe(bobSn);
      expect(aliceSn.replace(/\s+/g, "")).toMatch(/^\d{60}$/);
    } finally {
      await alice.syncService.stop();
      await bob.syncService.stop();
    }
  });

  it("completes libsignal Group Sender Keys + Sealed Sender + member-removal rotation end-to-end", async () => {
    const info = await fetchServerInfo();
    const alice = await createClientStack("r7b_grp_a");
    const bob = await createClientStack("r7b_grp_b");
    const carol = await createClientStack("r7b_grp_c");
    try {
      const aliceSealed = wireSealedSender(alice, info);
      const bobSealed = wireSealedSender(bob, info);
      const carolSealed = wireSealedSender(carol, info);
      await Promise.all([
        aliceSealed.ensureRegistered(),
        bobSealed.ensureRegistered(),
        carolSealed.ensureRegistered(),
      ]);

      const created = await alice.groupsApi.create({
        memberUserIds: [bob.userId, carol.userId],
      });
      const groupId = created.id;
      await alice.groupSyncService.syncGroup(groupId, created);
      await bob.groupSyncService.syncAll();
      await carol.groupSyncService.syncAll();
      await pumpAll([alice, bob, carol]);

      // Share group delivery access key with members.
      const grpKey = await aliceSealed.ensureGroupDeliveryKey(groupId);
      expect(grpKey).toBeTruthy();
      await bobSealed.rememberGroupDeliveryKey(groupId, grpKey!);
      await carolSealed.rememberGroupDeliveryKey(groupId, grpKey!);

      // Alice distributes her libsignal SenderKeyDistributionMessage over 1:1 PQXDH.
      await alice.groupSenderKeyService.distributeOwnKey(groupId);
      await bob.syncService.pullPending();
      await carol.syncService.pullPending();

      // Alice sends a sealed libsignal group message.
      const beforeRemoval = "group-sealed-before-" + crypto.randomUUID().slice(0, 8);
      await alice.groupSenderKeyService.encryptAndSendGroupText(groupId, beforeRemoval);

      // Alice's own device receives & drops its own echo copy.
      await alice.syncService.pullPending();
      await bob.syncService.pullPending();
      await carol.syncService.pullPending();

      const bobBefore = await bob.stores.messageStore.listByConversation(groupId, 20);
      const carolBefore = await carol.stores.messageStore.listByConversation(groupId, 20);
      expect(bobBefore.some((m) => m.plaintext === beforeRemoval)).toBe(true);
      expect(carolBefore.some((m) => m.plaintext === beforeRemoval)).toBe(true);

      // Remove Carol -> Alice rotates her libsignal Sender Key (fresh UUID distributionId).
      await alice.groupsApi.removeMember(groupId, carol.userId);
      await alice.groupSyncService.syncGroup(groupId);
      await alice.groupSenderKeyService.rotateOwnSenderKey(groupId);
      await bob.syncService.pullPending();

      const afterRemoval = "group-sealed-after-" + crypto.randomUUID().slice(0, 8);
      await alice.groupSenderKeyService.encryptAndSendGroupText(groupId, afterRemoval);
      await bob.syncService.pullPending();
      await carol.syncService.pullPending();

      const bobAfter = await bob.stores.messageStore.listByConversation(groupId, 20);
      const carolAfter = await carol.stores.messageStore.listByConversation(groupId, 20);
      expect(bobAfter.some((m) => m.plaintext === afterRemoval)).toBe(true);
      expect(carolAfter.some((m) => m.plaintext === afterRemoval)).toBe(false);
    } finally {
      await alice.syncService.stop();
      await bob.syncService.stop();
      await carol.syncService.stop();
    }
  });
});
