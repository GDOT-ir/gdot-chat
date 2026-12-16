/**
 * Phase 3 round 2: the strict setting ("don't send to groups with unverified new members") and
 * quarantine gate EVERY sender-key path: distribute, rotation, catch-up, share-with-user,
 * share-with-device and key-request replies. Fresh harness, users and group per test.
 */
import { describe, expect, it } from "vitest";

import { serializeSenderKeyRequest } from "@/lib/session/group-control-payload";
import { FakeGroupServer, type HarnessDevice } from "@/lib/test/group-harness";

async function setup() {
  const server = new FakeGroupServer();
  const blocked = new Set<string>();
  const alice = server.addDevice("alice", undefined, { shouldShareWith: async (_g, u) => !blocked.has(u) });
  const bob = server.addDevice("bob");
  const carol = server.addDevice("carol");
  blocked.add(carol.userId); // carol: new, unreviewed and unverified on alice's phone
  const groupId = server.createGroup(alice, [bob.userId, carol.userId]);
  return { server, alice, bob, carol, groupId, blocked };
}

/** Sender-key distributions (our key) queued from `from` to `to`; key requests do not count. */
const queuedTo = (server: FakeGroupServer, from: HarnessDevice, to: HarnessDevice) =>
  server.pendingDirect.filter(
    (p) => p.from === from && p.toDeviceId === to.deviceId && p.plaintext.includes('"t":"sender_key_distribution"'),
  ).length;

describe("strict group key sharing", () => {
  it("distribute on join and rotation skip the gated member but reach the others", async () => {
    const { server, alice, bob, carol, groupId } = await setup();
    await alice.sync.syncAll();
    expect(queuedTo(server, alice, bob)).toBeGreaterThan(0);
    expect(queuedTo(server, alice, carol)).toBe(0);
    await server.flushDirect();
    await alice.keys.rotateOwnSenderKey(groupId);
    expect(queuedTo(server, alice, bob)).toBeGreaterThan(0);
    expect(queuedTo(server, alice, carol)).toBe(0);
    await server.flushDirect();
  });

  it("catch-up, share-with-user and share-with-device send nothing to the gated member", async () => {
    const { server, alice, carol, groupId } = await setup();
    await alice.sync.syncAll();
    await server.flushDirect();
    await alice.keys.catchUpMissing(groupId);
    await alice.keys.shareOwnKeyWithUser(groupId, carol.userId);
    await alice.keys.shareOwnKeyWithDevice(groupId, carol.userId, carol.deviceId);
    await alice.keys.shareOwnKeysWithReleasedDevices(carol.userId, [carol.deviceId]);
    expect(queuedTo(server, alice, carol)).toBe(0);
  });

  it("released-device sharing counts only devices that actually got the key", async () => {
    const { server, alice, bob, carol, blocked } = await setup();
    await alice.sync.syncAll();
    await server.flushDirect();
    expect(await alice.keys.shareOwnKeysWithReleasedDevices(carol.userId, [carol.deviceId])).toBe(0);
    expect(await alice.keys.shareOwnKeysWithReleasedDevices(bob.userId, [bob.deviceId])).toBe(1);
    blocked.delete(carol.userId);
    expect(await alice.keys.shareOwnKeysWithReleasedDevices(carol.userId, [carol.deviceId])).toBe(1);
  });

  it("a key request from the gated member is refused with not_reviewed", async () => {
    const { server, alice, carol, groupId } = await setup();
    await alice.sync.syncAll();
    await carol.sync.syncAll();
    await server.flushDirect();
    const outcome = await alice.keys.ingestControlPlaintextDetailed(
      serializeSenderKeyRequest({ groupId, requesterUserId: carol.userId, requesterDeviceId: carol.deviceId }),
      { senderUserId: carol.userId, senderDeviceId: carol.deviceId, channel: "direct" },
    );
    expect(JSON.stringify(outcome)).toContain("not_reviewed");
    expect(queuedTo(server, alice, carol)).toBe(0);
  });

  it("once the member is verified, sharing works and they decrypt", async () => {
    const { server, alice, carol, groupId, blocked } = await setup();
    for (const d of [alice, carol]) await d.sync.syncAll();
    await server.flushDirect();
    blocked.delete(carol.userId);
    await alice.keys.shareOwnKeyWithUser(groupId, carol.userId);
    expect(queuedTo(server, alice, carol)).toBeGreaterThan(0);
    await server.flushDirect();
    const text = "hello-" + crypto.randomUUID();
    await alice.keys.encryptAndSendGroupText(groupId, text);
    expect(await server.readLatestFrom(carol, alice)).toEqual({ text });
  });
});
