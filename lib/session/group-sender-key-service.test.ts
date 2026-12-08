import { describe, expect, it } from "vitest";

import {
  createSendingSenderKeyState,
  parseDistribution,
  serializeDistribution,
  toDistribution,
  SENDER_KEY_MESSAGE_TYPE,
} from "@/lib/crypto/sender-keys";
import { bytesToBase64, textToBytes } from "@/lib/crypto/encoding";
import { serializeSenderKeyRequest } from "@/lib/session/group-control-payload";
import { SK_REQUEST_REPLY_MIN_INTERVAL_MS } from "@/lib/session/group-sender-key-service";
import { FakeGroupServer, type HarnessDevice } from "@/lib/test/group-harness";

async function syncedGroup(names: string[]) {
  const server = new FakeGroupServer();
  const devs = names.map((n) => server.addDevice(n));
  const [creator, ...rest] = devs;
  const groupId = server.createGroup(
    creator!,
    rest.map((d) => d.userId),
  );
  for (const d of devs) await d.sync.syncAll();
  await server.flushDirect();
  return { server, devs, groupId };
}

const direct = (d: HarnessDevice) => ({
  senderUserId: d.userId,
  senderDeviceId: d.deviceId,
  channel: "direct" as const,
});

describe("GroupSenderKeyService", () => {
  it("encrypts group text with Sender Keys message type and v2 signed wire", async () => {
    const { server, devs, groupId } = await syncedGroup(["alice", "bob"]);
    const [alice, bob] = devs as [HarnessDevice, HarnessDevice];
    const text = `hi_${crypto.randomUUID().slice(0, 6)}`;
    await alice.keys.encryptAndSendGroupText(groupId, text);
    const env = bob.inbox.at(-1)!;
    const wire = JSON.parse(Buffer.from(env.ciphertextBase64, "base64").toString("utf8"));
    expect(wire).toMatchObject({ v: 2, keyId: expect.any(Number) });
    expect(wire).toHaveProperty("signatureB64");
    expect(wire).not.toHaveProperty("macB64");
    expect(await server.readLatestFrom(bob, alice)).toEqual({ text });
    expect(typeof SENDER_KEY_MESSAGE_TYPE).toBe("number");
  });

  it("encryptAndSendGroupPlaintext fans out structured reaction payloads", async () => {
    const { server, devs, groupId } = await syncedGroup(["alice", "bob"]);
    const [alice, bob] = devs as [HarnessDevice, HarnessDevice];
    const payload = JSON.stringify({
      v: 1,
      t: "reaction",
      op: "add",
      emoji: "👍",
      targetServerEnvelopeId: crypto.randomUUID(),
    });
    const before = bob.inbox.length;
    await alice.keys.encryptAndSendGroupPlaintext(groupId, payload);
    expect(bob.inbox.length).toBe(before + 1);
    const r = await server.readLatestFrom(bob, alice);
    expect(r).not.toBe("failed");
  });

  it("reports missing_key when distribution absent; legacy v1 ciphertext fails", async () => {
    const { devs, groupId } = await syncedGroup(["alice", "bob"]);
    const [, bob] = devs as [HarnessDevice, HarnessDevice];
    const unknownSender = crypto.randomUUID();
    const sending = await createSendingSenderKeyState();
    const { encryptSenderKey } = await import("@/lib/crypto/sender-keys");
    const { wire } = await encryptSenderKey(sending, textToBytes("x"));
    expect(
      await bob.keys.tryDecryptGroupCiphertext({
        groupId,
        senderUserId: unknownSender,
        senderDeviceId: crypto.randomUUID(),
        ciphertextBase64: bytesToBase64(textToBytes(JSON.stringify(wire))),
      }),
    ).toBe("missing_key");
    const legacy = JSON.stringify({
      v: 1,
      keyId: 1,
      iteration: 0,
      ciphertextB64: "AQ==",
      macB64: bytesToBase64(new Uint8Array(32)),
      nonceB64: bytesToBase64(new Uint8Array(12)),
    });
    expect(
      await bob.keys.tryDecryptGroupCiphertext({
        groupId,
        senderUserId: unknownSender,
        senderDeviceId: crypto.randomUUID(),
        ciphertextBase64: bytesToBase64(textToBytes(legacy)),
      }),
    ).toBe("failed");
  });

  it("applies verified control as a system row and sends E2EE group_control", async () => {
    const { server, devs, groupId } = await syncedGroup(["alice", "bob"]);
    const [alice, bob] = devs as [HarnessDevice, HarnessDevice];
    const messages: { plaintext: string; senderDeviceId: string }[] = [];
    const { GroupSenderKeyService } = await import("@/lib/session/group-sender-key-service");
    const withMessages = new GroupSenderKeyService({
      store: alice.keyStore,
      groupStore: alice.groupStore,
      groupsApi: server.apiFor(alice),
      localUserId: alice.userId,
      localDeviceId: alice.deviceId,
      clock: server.clock,
      listMemberDevices: async () => [],
      distribute: async () => undefined,
      messageStore: {
        insert: async (m: { plaintext: string; senderDeviceId: string }) => {
          messages.push({ plaintext: m.plaintext, senderDeviceId: m.senderDeviceId });
        },
        getByServerEnvelopeId: async () => null,
      } as never,
      resolveUsername: async (id) => (id === alice.userId ? "alice" : "bob"),
    });
    await withMessages.applyVerifiedGroupControl({
      groupId,
      event: "removed",
      actorUserId: alice.userId,
      subjectUserId: bob.userId,
      serverEnvelopeId: crypto.randomUUID(),
    });
    expect(
      messages.some((m) => m.plaintext.includes("removed") && m.senderDeviceId === "system"),
    ).toBe(true);
    const before = bob.inbox.length;
    await alice.keys.sendGroupControl(groupId, "removed", { subjectUserId: bob.userId });
    expect(bob.inbox.length).toBe(before + 1);
  });

  it("step 9: a blocked member gets nothing and a refused device is skipped; the rest still get the key", async () => {
    const { server, devs, groupId } = await syncedGroup(["alice", "bob", "carol"]);
    const [alice, bob, carol] = devs as [HarnessDevice, HarnessDevice, HarnessDevice];
    const ghost = crypto.randomUUID();
    const got: string[] = [];
    const { GroupSenderKeyService } = await import("@/lib/session/group-sender-key-service");
    let failNetwork = false;
    const svc = new GroupSenderKeyService({
      store: alice.keyStore,
      groupStore: alice.groupStore,
      groupsApi: server.apiFor(alice),
      localUserId: alice.userId,
      localDeviceId: alice.deviceId,
      clock: server.clock,
      listMemberDevices: async (userId) => {
        if (userId === bob.userId) throw Object.assign(new Error("identity changed"), { name: "UnverifiedDeviceError" });
        if (userId === carol.userId) return [{ deviceId: carol.deviceId }, { deviceId: ghost }];
        return [{ deviceId: alice.deviceId }];
      },
      distribute: async ({ recipientDeviceId }) => {
        if (failNetwork) throw new Error("network request failed");
        if (recipientDeviceId === ghost) throw Object.assign(new Error("not verified"), { name: "UnverifiedDeviceError" });
        got.push(recipientDeviceId);
      },
    });
    await svc.distributeOwnKey(groupId);
    expect(got).toEqual([carol.deviceId]);
    await svc.shareOwnKeyWithUser(groupId, carol.userId);
    expect(got).toEqual([carol.deviceId, carol.deviceId]);
    await svc.shareOwnKeyWithUser(groupId, bob.userId);
    expect(got).toHaveLength(2);
    failNetwork = true;
    await expect(svc.distributeOwnKey(groupId)).rejects.toThrow(/network/);
  });

  it("first join sends each other device exactly one distribution and one request", async () => {
    const server = new FakeGroupServer();
    const alice = server.addDevice("alice");
    const bob = server.addDevice("bob");
    const bobPhone = server.addDevice("bob-phone", bob.userId);
    const groupId = server.createGroup(alice, [bob.userId]);
    await alice.sync.syncAll();
    const fromAlice = server.pendingDirect.filter((p) => p.from === alice);
    for (const d of [bob, bobPhone]) {
      const to = fromAlice.filter((p) => p.toDeviceId === d.deviceId).map((p) => JSON.parse(p.plaintext).t);
      expect(to.sort()).toEqual(["sender_key_distribution", "sender_key_request"]);
    }
    void groupId;
  });

  describe("SEC-01: distribution bound to the authenticated sender", () => {
    it("rejects a distribution whose payload sender is not the authenticated sender", async () => {
      const { devs, groupId } = await syncedGroup(["alice", "bob", "carol", "mallory"]);
      const [, bob, carol, mallory] = devs as HarnessDevice[];
      const fake = await createSendingSenderKeyState();
      const spoof = serializeDistribution(
        toDistribution(groupId, bob!.userId, bob!.deviceId, fake),
      );
      const out = await carol!.keys.ingestControlPlaintextDetailed(spoof, direct(mallory!));
      expect(out).toMatchObject({ consumed: true, kind: "distribution", accepted: false, reason: "sender_mismatch" });
      expect(
        await carol!.keyStore.get(groupId, bob!.userId, bob!.deviceId, fake.keyId),
      ).toBeNull();
    });

    it("refuses to replace an existing (sender, keyId) with different material", async () => {
      const { server, devs, groupId } = await syncedGroup(["alice", "bob", "carol"]);
      const [, bob, carol] = devs as HarnessDevice[];
      const real = (await bob!.keyStore.getOwn(groupId, bob!.userId, bob!.deviceId))!;
      const evil = await createSendingSenderKeyState(real.keyId); // same keyId, other keys
      const replacement = serializeDistribution(
        toDistribution(groupId, bob!.userId, bob!.deviceId, evil),
      );
      // Even arriving over Bob's own authenticated session it must not replace.
      const out = await carol!.keys.ingestControlPlaintextDetailed(replacement, direct(bob!));
      expect(out).toMatchObject({ accepted: false, reason: "conflicting_key" });
      const stored = await carol!.keyStore.get(groupId, bob!.userId, bob!.deviceId, real.keyId);
      expect(Buffer.from(stored!.signingPublicKey).equals(Buffer.from(real.signingPublicKey))).toBe(true);

      const text = `still-bob-${crypto.randomUUID()}`;
      await bob!.keys.encryptAndSendGroupText(groupId, text);
      expect(await server.readLatestFrom(carol!, bob!)).toEqual({ text });
    });

    it("accepts a legitimate re-share of the same key without rewinding state", async () => {
      const { server, devs, groupId } = await syncedGroup(["alice", "bob"]);
      const [alice, bob] = devs as HarnessDevice[];
      await bob!.keys.encryptAndSendGroupText(groupId, "m0");
      expect(await server.readLatestFrom(alice!, bob!)).toEqual({ text: "m0" });
      await bob!.keys.encryptAndSendGroupText(groupId, "m1");
      // Re-share (e.g. request reply) at a later iteration.
      await bob!.keys.shareOwnKeyWithDevice(groupId, alice!.userId, alice!.deviceId);
      await server.flushDirect();
      const last = alice!.controlLog.at(-1)!;
      expect(last.outcome).toMatchObject({ kind: "distribution", accepted: true });
      expect(await server.readLatestFrom(alice!, bob!)).toEqual({ text: "m1" });
    });

    it("never accepts a distribution via the group channel", async () => {
      const { devs, groupId } = await syncedGroup(["alice", "bob"]);
      const [alice, bob] = devs as HarnessDevice[];
      const k = await createSendingSenderKeyState();
      const skd = serializeDistribution(toDistribution(groupId, bob!.userId, bob!.deviceId, k));
      const out = await alice!.keys.ingestControlPlaintextDetailed(skd, {
        ...direct(bob!),
        channel: "group",
      });
      expect(out).toMatchObject({ accepted: false, reason: "wrong_channel" });
    });

    it("rejects distributions from non-members (after one membership refresh)", async () => {
      const { server, devs, groupId } = await syncedGroup(["alice", "bob"]);
      const [alice] = devs as HarnessDevice[];
      const outsider = server.addDevice("outsider");
      const k = await createSendingSenderKeyState();
      const skd = serializeDistribution(
        toDistribution(groupId, outsider.userId, outsider.deviceId, k),
      );
      const out = await alice!.keys.ingestControlPlaintextDetailed(skd, direct(outsider));
      expect(out).toMatchObject({ accepted: false, reason: "sender_not_member" });
      expect(await alice!.keyStore.get(groupId, outsider.userId, outsider.deviceId)).toBeNull();
    });

    it("drops legacy v1 distributions and context-less ingestion", async () => {
      const { devs, groupId } = await syncedGroup(["alice", "bob"]);
      const [alice, bob] = devs as HarnessDevice[];
      const legacy = JSON.stringify({
        v: 1,
        t: "sender_key_distribution",
        groupId,
        senderUserId: bob!.userId,
        senderDeviceId: bob!.deviceId,
        keyId: 9,
        iteration: 0,
        chainKeyB64: bytesToBase64(new Uint8Array(32)),
        macKeyB64: bytesToBase64(new Uint8Array(32)),
      });
      expect(
        await alice!.keys.ingestControlPlaintextDetailed(legacy, direct(bob!)),
      ).toMatchObject({ consumed: true, accepted: false, reason: "unsupported_version" });
      const k = await createSendingSenderKeyState();
      const skd = serializeDistribution(toDistribution(groupId, bob!.userId, bob!.deviceId, k));
      expect(await alice!.keys.ingestControlPlaintextDetailed(skd)).toMatchObject({
        accepted: false,
        reason: "no_context",
      });
      expect(parseDistribution(skd)).not.toBeNull();
    });
  });

  describe("SEC-06: sender-key requests", () => {
    it("a removed member cannot fetch the post-rotation key", async () => {
      const { server, devs, groupId } = await syncedGroup(["alice", "bob", "carol"]);
      const [alice, bob, carol] = devs as HarnessDevice[];
      server.removeMember(groupId, carol!.userId);
      for (const d of [alice!, bob!, carol!]) await d.sync.syncGroup(groupId);
      await server.flushDirect();
      const rotated = (await bob!.keyStore.getOwn(groupId, bob!.userId, bob!.deviceId))!;

      // Carol asks Bob directly over her real 1:1 session.
      const req = serializeSenderKeyRequest({
        groupId,
        requesterUserId: carol!.userId,
        requesterDeviceId: carol!.deviceId,
      });
      server.now += SK_REQUEST_REPLY_MIN_INTERVAL_MS * 2;
      const out = await bob!.keys.ingestControlPlaintextDetailed(req, direct(carol!));
      expect(out).toMatchObject({ kind: "request", replied: false, reason: "sender_not_member" });
      await server.flushDirect();
      expect(
        await carol!.keyStore.get(groupId, bob!.userId, bob!.deviceId, rotated.keyId),
      ).toBeNull();

      // And she cannot impersonate a member to get it delivered to her.
      const spoofed = serializeSenderKeyRequest({
        groupId,
        requesterUserId: alice!.userId,
        requesterDeviceId: alice!.deviceId,
      });
      expect(
        await bob!.keys.ingestControlPlaintextDetailed(spoofed, direct(carol!)),
      ).toMatchObject({ replied: false, reason: "sender_mismatch" });

      const secret = `post-rotation-${crypto.randomUUID()}`;
      await bob!.keys.encryptAndSendGroupText(groupId, secret);
      expect(await server.readLatestFrom(alice!, bob!)).toEqual({ text: secret });
    });

    it("answers an active member, rate-limited per (group, requester)", async () => {
      const { server, devs, groupId } = await syncedGroup(["alice", "bob"]);
      const [alice, bob] = devs as HarnessDevice[];
      const req = serializeSenderKeyRequest({
        groupId,
        requesterUserId: alice!.userId,
        requesterDeviceId: alice!.deviceId,
      });
      server.now += SK_REQUEST_REPLY_MIN_INTERVAL_MS * 2;
      expect(await bob!.keys.ingestControlPlaintextDetailed(req, direct(alice!))).toMatchObject({
        replied: true,
      });
      expect(await bob!.keys.ingestControlPlaintextDetailed(req, direct(alice!))).toMatchObject({
        replied: false,
        reason: "rate_limited",
      });
      server.now += SK_REQUEST_REPLY_MIN_INTERVAL_MS + 1;
      expect(await bob!.keys.ingestControlPlaintextDetailed(req, direct(alice!))).toMatchObject({
        replied: true,
      });
      expect(
        await bob!.keys.ingestControlPlaintextDetailed(req, { ...direct(alice!), channel: "group" }),
      ).toMatchObject({ replied: false, reason: "wrong_channel" });
    });

    it("ignores requests from outsiders", async () => {
      const { server, devs, groupId } = await syncedGroup(["alice", "bob"]);
      const [, bob] = devs as HarnessDevice[];
      const outsider = server.addDevice("outsider");
      const req = serializeSenderKeyRequest({
        groupId,
        requesterUserId: outsider.userId,
        requesterDeviceId: outsider.deviceId,
      });
      expect(await bob!.keys.ingestControlPlaintextDetailed(req, direct(outsider))).toMatchObject({
        replied: false,
        reason: "sender_not_member",
      });
    });
  });
});
