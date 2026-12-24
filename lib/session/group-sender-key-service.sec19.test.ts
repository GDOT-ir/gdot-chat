
import { describe, expect, it } from "vitest";

import {
  serializeDistribution,
  toDistribution,
  DEFAULT_MAX_SKIP,
} from "@/lib/crypto/sender-keys";
import { SK_AUTO_REQUEST_MIN_INTERVAL_MS, SK_REQUEST_REPLY_MIN_INTERVAL_MS } from "@/lib/session/group-sender-key-service";
import { parseSenderKeyRequest } from "@/lib/session/group-control-payload";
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

/** Bob sends `n` group messages that Alice does NOT decrypt (she was offline). */
async function bobSendsUndelivered(
  bob: HarnessDevice,
  groupId: string,
  n: number,
): Promise<void> {
  for (let i = 0; i < n; i++) {
    await bob.keys.encryptAndSendGroupText(groupId, 'offline_' + i + '_' + crypto.randomUUID());
  }
}

describe("SEC-19: TOO_OLD recovery in GroupSenderKeyService", () => {
  it("a message > 500 ahead returns missing_key, requests the sender key, and a fresh distribution moves state forward", async () => {
    const { server, devs, groupId } = await syncedGroup(["alice", "bob"]);
    const [alice, bob] = devs as [HarnessDevice, HarnessDevice];
    // Establish: Alice holds Bob's key at iteration 0 (decrypt one message? keep at start).
    const before = await alice.keyStore.get(groupId, bob.userId, bob.deviceId);
    expect(before).not.toBeNull();
    const startIteration = before!.iteration;

    await bobSendsUndelivered(bob, groupId, startIteration + DEFAULT_MAX_SKIP + 2);
    const bobRequestsBefore = bob.controlLog.filter((c) => "kind" in c.outcome && c.outcome.kind === "request").length;

    const held = await server.readLatestFrom(alice, bob);
    expect(held).toBe("missing_key");
    // Stored state unchanged by the failed decrypt.
    const afterFail = await alice.keyStore.get(groupId, bob.userId, bob.deviceId);
    expect(afterFail!.iteration).toBe(startIteration);

    // Alice asked Bob for his key (throttled auto-request).
    // Past the SEC-06 reply rate limit (the harness clock is fixed otherwise).
    server.now += SK_REQUEST_REPLY_MIN_INTERVAL_MS + 1;
    await server.flushDirect();
    const bobRequestsAfter = bob.controlLog.filter((c) => "kind" in c.outcome && c.outcome.kind === "request").length;
    expect(bobRequestsAfter).toBe(bobRequestsBefore + 1);

    // Bob's reply (fresh distribution at his current iteration) reached Alice and was accepted.
    const lastDist = [...alice.controlLog]
      .reverse()
      .find((c) => c.from === bob.name && "kind" in c.outcome && c.outcome.kind === "distribution");
    expect(lastDist?.outcome).toMatchObject({ accepted: true });
    const moved = await alice.keyStore.get(groupId, bob.userId, bob.deviceId);
    const bobOwn = await bob.keyStore.getOwn(groupId, bob.userId, bob.deviceId);
    expect(moved!.iteration).toBe(bobOwn!.iteration);
    expect(moved!.iteration).toBeGreaterThan(startIteration + DEFAULT_MAX_SKIP);

    // The held old message is now behind the new position (unrecoverable), not a crash.
    expect(await server.readLatestFrom(alice, bob)).toBe("failed");

    // New messages from Bob decrypt again.
    const text = 'after_recovery_' + crypto.randomUUID();
    await bob.keys.encryptAndSendGroupText(groupId, text);
    expect(await server.readLatestFrom(alice, bob)).toEqual({ text });
  });

  it("recovers even when the sender is more than 2000 messages ahead", async () => {
    const { server, devs, groupId } = await syncedGroup(["alice", "bob"]);
    const [alice, bob] = devs as [HarnessDevice, HarnessDevice];
    const start = (await alice.keyStore.get(groupId, bob.userId, bob.deviceId))!.iteration;
    await bobSendsUndelivered(bob, groupId, start + 2005);
    expect(await server.readLatestFrom(alice, bob)).toBe("missing_key");
    server.now += SK_REQUEST_REPLY_MIN_INTERVAL_MS + 1;
    await server.flushDirect();
    const moved = await alice.keyStore.get(groupId, bob.userId, bob.deviceId);
    const bobOwn = await bob.keyStore.getOwn(groupId, bob.userId, bob.deviceId);
    expect(moved!.iteration).toBe(bobOwn!.iteration);
    const text = 'far_ahead_' + crypto.randomUUID();
    await bob.keys.encryptAndSendGroupText(groupId, text);
    expect(await server.readLatestFrom(alice, bob)).toEqual({ text });
  }, 60_000);

  it("a re-share within the skip bound never moves state forward (missed messages stay decryptable)", async () => {
    const { server, devs, groupId } = await syncedGroup(["alice", "bob"]);
    const [alice, bob] = devs as [HarnessDevice, HarnessDevice];
    const start = (await alice.keyStore.get(groupId, bob.userId, bob.deviceId))!.iteration;
    const missedCount = 3;
    const texts: string[] = [];
    for (let i = 0; i < missedCount; i++) {
      const t = 'missed_' + i + '_' + crypto.randomUUID();
      texts.push(t);
      await bob.keys.encryptAndSendGroupText(groupId, t);
    }
    const missedEnvs = alice.inbox.filter((e) => e.senderDeviceId === bob.deviceId).slice(-missedCount);
    await bob.keys.shareOwnKeyWithDevice(groupId, alice.userId, alice.deviceId);
    await server.flushDirect();
    const stored = await alice.keyStore.get(groupId, bob.userId, bob.deviceId);
    expect(stored!.iteration).toBe(start);
    for (let i = 0; i < missedCount; i++) {
      expect(await alice.keys.tryDecryptGroupCiphertext(missedEnvs[i]!)).toEqual({ text: texts[i] });
    }
  });

  it("a forward distribution with the same signing key but different chain material is still rejected", async () => {
    const { devs, groupId } = await syncedGroup(["alice", "bob"]);
    const [alice, bob] = devs as [HarnessDevice, HarnessDevice];
    const stored = (await alice.keyStore.get(groupId, bob.userId, bob.deviceId))!;
    const forged = toDistribution(groupId, bob.userId, bob.deviceId, {
      keyId: stored.keyId,
      iteration: stored.iteration + DEFAULT_MAX_SKIP + 10,
      chainKey: crypto.getRandomValues(new Uint8Array(32)),
      signingPublicKey: stored.signingPublicKey,
      signingPrivateKey: null,
    });
    const out = await alice.keys.ingestControlPlaintextDetailed(serializeDistribution(forged), direct(bob));
    expect(out).toMatchObject({ accepted: false, reason: "conflicting_key" });
    const after = await alice.keyStore.get(groupId, bob.userId, bob.deviceId);
    expect(after!.iteration).toBe(stored.iteration);
  });

  it("auto-request on TOO_OLD is throttled", async () => {
    const { server, devs, groupId } = await syncedGroup(["alice", "bob"]);
    const [alice, bob] = devs as [HarnessDevice, HarnessDevice];
    const start = (await alice.keyStore.get(groupId, bob.userId, bob.deviceId))!.iteration;
    await bobSendsUndelivered(bob, groupId, start + DEFAULT_MAX_SKIP + 2);
    const env = [...alice.inbox].reverse().find((e) => e.senderDeviceId === bob.deviceId)!;
    expect(await alice.keys.tryDecryptGroupCiphertext(env)).toBe("missing_key");
    expect(await alice.keys.tryDecryptGroupCiphertext(env)).toBe("missing_key");
    const queued = server.pendingDirect.length;
    // Both attempts within the throttle window produce a single request.
    expect(queued).toBe(1);
    expect(SK_AUTO_REQUEST_MIN_INTERVAL_MS).toBeGreaterThan(0);
    const req = server.pendingDirect[0]!;
    expect(parseSenderKeyRequest(req.plaintext)).toMatchObject({ groupId });
  });
});
