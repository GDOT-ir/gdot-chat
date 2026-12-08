/**
 * BUG-08: app open (GroupSenderKeyService.catchUpMissing) only shares / requests the sender keys
 * that are still missing, and never misses one. Every test builds its own fake server, devices
 * and groups (FakeGroupServer: membership only via GroupSyncService, per-device stores).
 */
import { describe, expect, it } from "vitest";

import { FakeGroupServer, type HarnessDevice } from "@/lib/test/group-harness";
import { SK_CATCHUP_REQUEST_MIN_INTERVAL_MS } from "@/lib/session/group-sender-key-service";
import {
  keyValueSenderKeyShareLog,
  memorySenderKeyShareLog,
  shareLogDeviceRef,
  SENDER_KEY_SHARE_LOG_PREFIX,
} from "@/lib/session/sender-key-share-log";

function setup() {
  const server = new FakeGroupServer();
  const dev = (name: string, userId?: string) => server.addDevice(name, userId, { shareLog: memorySenderKeyShareLog() });
  return { server, dev };
}

async function joinAll(server: FakeGroupServer, devices: HarnessDevice[]) {
  for (const d of devices) await d.sync.syncAll();
  await server.flushDirect();
}

/** Direct (1:1) control posts `from` makes while running `fn`, by recipient device. */
async function postsDuring(server: FakeGroupServer, from: HarnessDevice, fn: () => Promise<unknown>) {
  const start = server.pendingDirect.length;
  await fn();
  return server.pendingDirect.slice(start).filter((p) => p.from === from);
}

async function everyoneReads(server: FakeGroupServer, groupId: string, sender: HarnessDevice, readers: HarnessDevice[]) {
  const text = `m-${crypto.randomUUID()}`;
  await sender.keys.encryptAndSendGroupText(groupId, text);
  for (const r of readers) expect(await server.readLatestFrom(r, sender)).toEqual({ text });
}

describe("BUG-08: incremental sender-key catch-up on app open", () => {
  it("a second open with nothing new posts nothing, and the group still works", async () => {
    const { server, dev } = setup();
    const alice = dev("alice");
    const bob = dev("bob");
    const carol = dev("carol");
    const groupId = server.createGroup(alice, [bob.userId, carol.userId]);
    await joinAll(server, [alice, bob, carol]);
    await everyoneReads(server, groupId, alice, [bob, carol]);
    await everyoneReads(server, groupId, bob, [alice, carol]);
    await everyoneReads(server, groupId, carol, [alice, bob]);

    for (const d of [alice, bob, carol]) {
      const posts = await postsDuring(server, d, () => d.keys.catchUpMissing(groupId));
      expect(posts).toEqual([]);
    }
    await everyoneReads(server, groupId, bob, [alice, carol]);
  });

  it("a member's new device gets our key and is asked for its key; nobody else is contacted", async () => {
    const { server, dev } = setup();
    const alice = dev("alice");
    const bob = dev("bob");
    const carol = dev("carol");
    const groupId = server.createGroup(alice, [bob.userId, carol.userId]);
    await joinAll(server, [alice, bob, carol]);
    await everyoneReads(server, groupId, alice, [bob, carol]);

    // Carol links a tablet while Alice's app is closed.
    const carolTab = dev("carol-tab", carol.userId);
    await carolTab.sync.syncAll();
    // Its own join distribution is still in flight (not delivered) when Alice opens.
    server.pendingDirect.length = 0;

    const posts = await postsDuring(server, alice, () => alice.keys.catchUpMissing(groupId));
    expect(new Set(posts.map((p) => p.toDeviceId))).toEqual(new Set([carolTab.deviceId]));
    expect(posts).toHaveLength(2); // our key + "send me yours"
    await server.flushDirect();
    await everyoneReads(server, groupId, alice, [bob, carol, carolTab]);
    await everyoneReads(server, groupId, carolTab, [alice]);
  });

  it("after a rotation (member removed) open does not repeat it, the rest read, the removed member cannot", async () => {
    const { server, dev } = setup();
    const alice = dev("alice");
    const bob = dev("bob");
    const carol = dev("carol");
    const groupId = server.createGroup(alice, [bob.userId, carol.userId]);
    await joinAll(server, [alice, bob, carol]);
    await everyoneReads(server, groupId, alice, [bob, carol]);

    server.removeMember(groupId, carol.userId);
    for (const d of [alice, bob]) await d.sync.syncGroup(groupId);
    await server.flushDirect();
    // Rotation already posted the new key: open does not repeat it.
    expect(await postsDuring(server, alice, () => alice.keys.catchUpMissing(groupId))).toEqual([]);
    const carolInbox = carol.inbox.length;
    await everyoneReads(server, groupId, alice, [bob]);
    await everyoneReads(server, groupId, bob, [alice]);
    expect(carol.inbox.length).toBe(carolInbox);
    // Even a leaked copy of the new traffic cannot be opened with what Carol holds.
    const leaked = bob.inbox.at(-1)!;
    expect(await carol.keys.tryDecryptGroupCiphertext(leaked)).not.toEqual(expect.objectContaining({ text: expect.any(String) }));
  });

  it("a post that failed is retried on the next open (not marked as shared)", async () => {
    const { server, dev } = setup();
    const alice = dev("alice");
    const bob = dev("bob");
    const groupId = server.createGroup(alice, [bob.userId]);
    // Bob's first join posts fail (relay down from his phone); Alice's are fine.
    server.directDown.add(bob.deviceId);
    await alice.sync.syncAll();
    await bob.sync.syncAll().catch(() => undefined);
    server.directDown.delete(bob.deviceId);

    // Bob opens the app before anything else reached him: his key goes to Alice now.
    const posts = await postsDuring(server, bob, () => bob.keys.catchUpMissing(groupId));
    expect(posts.map((p) => p.toDeviceId)).toContain(alice.deviceId);
    await server.flushDirect();
    await everyoneReads(server, groupId, bob, [alice]);
    await everyoneReads(server, groupId, alice, [bob]);
  });

  it("a member device we hold no key from is asked again only after the interval", async () => {
    const { server, dev } = setup();
    const alice = dev("alice");
    const bob = dev("bob");
    const groupId = server.createGroup(alice, [bob.userId]);
    await alice.sync.syncAll();
    await bob.sync.syncAll();
    server.pendingDirect.length = 0; // Bob's key and his replies never arrive (offline phone).

    const asked = async () =>
      (await postsDuring(server, alice, () => alice.keys.catchUpMissing(groupId))).filter((p) => p.toDeviceId === bob.deviceId)
        .length;
    // Alice's join already asked Bob → app open right after does not ask again.
    expect(await asked()).toBe(0);
    server.now += SK_CATCHUP_REQUEST_MIN_INTERVAL_MS;
    expect(await asked()).toBe(1);
    expect(await asked()).toBe(0);
    // Once Bob answers, nothing more is asked even after the interval.
    await server.flushDirect();
    await bob.keys.catchUpForLinkedDevice(groupId);
    await server.flushDirect();
    server.now += SK_CATCHUP_REQUEST_MIN_INTERVAL_MS;
    expect(await asked()).toBe(0);
    await everyoneReads(server, groupId, bob, [alice]);
  });

  it("without a share log the previous full catch-up runs (legacy wiring)", async () => {
    const server = new FakeGroupServer();
    const alice = server.addDevice("alice");
    const bob = server.addDevice("bob");
    const groupId = server.createGroup(alice, [bob.userId]);
    await joinAll(server, [alice, bob]);
    const posts = await postsDuring(server, alice, () => alice.keys.catchUpMissing(groupId));
    expect(posts.filter((p) => p.toDeviceId === bob.deviceId)).toHaveLength(2);
  });
});

describe("sender-key share log", () => {
  it("a new key id starts a fresh set; request times survive; entries are per device and group", async () => {
    const log = memorySenderKeyShareLog();
    const me = crypto.randomUUID();
    const g = crypto.randomUUID();
    const a = shareLogDeviceRef(crypto.randomUUID(), crypto.randomUUID());
    const b = shareLogDeviceRef(crypto.randomUUID(), crypto.randomUUID());
    await log.recordShared(me, g, 1, [a]);
    await log.recordShared(me, g, 1, [b, a]);
    expect(await log.sharedWith(me, g, 1)).toEqual(new Set([a, b]));
    await log.recordRequested(me, g, [a], 123);
    await log.recordShared(me, g, 2, [b]);
    expect(await log.sharedWith(me, g, 1)).toEqual(new Set());
    expect(await log.sharedWith(me, g, 2)).toEqual(new Set([b]));
    expect((await log.requestedAt(me, g)).get(a)).toBe(123);
    expect(await log.sharedWith(crypto.randomUUID(), g, 2)).toEqual(new Set());
    expect(await log.sharedWith(me, crypto.randomUUID(), 2)).toEqual(new Set());
    for (const k of log.store.keys()) expect(k.startsWith(SENDER_KEY_SHARE_LOG_PREFIX)).toBe(true);
  });

  it("concurrent writes are not lost and a corrupt entry reads as empty", async () => {
    const data = new Map<string, string>();
    const slow = {
      getItem: async (k: string) => {
        await new Promise((r) => setTimeout(r, 1));
        return data.get(k) ?? null;
      },
      setItem: async (k: string, v: string) => void data.set(k, v),
    };
    const log = keyValueSenderKeyShareLog(slow);
    const me = crypto.randomUUID();
    const g = crypto.randomUUID();
    const refs = Array.from({ length: 10 }, () => shareLogDeviceRef(crypto.randomUUID(), crypto.randomUUID()));
    await Promise.all(refs.map((r) => log.recordShared(me, g, 7, [r])));
    expect((await log.sharedWith(me, g, 7)).size).toBe(10);
    for (const k of data.keys()) data.set(k, "{not json");
    expect(await log.sharedWith(me, g, 7)).toEqual(new Set());
    await log.recordShared(me, g, 7, [refs[0]!]);
    expect(await log.sharedWith(me, g, 7)).toEqual(new Set([refs[0]!]));
  });
});
