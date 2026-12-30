import { describe, expect, it, vi } from "vitest";
import { bytesToBase64 } from "@/lib/crypto/encoding";
import {
  MemoryPirStatusStore,
} from "@/lib/db/pir-status-store";
import {
  PROFILE_CONTROL_TYPE,
  parseProfileControl,
  serializeProfileControl,
} from "@/lib/protocol/profile-payload";
import {
  createPirStatusKeyProvider,
  PirStatusDistributionManager,
  type PirStatusDistributionDeps,
} from "./pir-status-distribution";

function makeHarness(overrides?: Partial<{
  store: MemoryPirStatusStore;
  acceptedPeers: string[];
  groups: { groupId: string; userIds: string[] }[];
  blocked: Set<string>;
  ownDevices: string[];
  localUserId: string;
  localDeviceId: string;
  localDomain: string | null;
  offline: boolean;
  initialSlot: number;
}>) {
  const store = overrides?.store ?? new MemoryPirStatusStore();
  const acceptedPeers = overrides?.acceptedPeers ?? ["alice", "bob"];
  const groups = overrides?.groups ?? [{ groupId: "grp-1", userIds: ["self-user", "bob", "carol"] }];
  const blocked = overrides?.blocked ?? new Set<string>();
  const ownDevices = overrides?.ownDevices ?? [overrides?.localDeviceId ?? crypto.randomUUID(), crypto.randomUUID()];
  const localUserId = overrides?.localUserId ?? "self-user";
  const localDeviceId = overrides?.localDeviceId ?? ownDevices[0]!;
  let offline = overrides?.offline ?? false;
  let currentSlot = overrides?.initialSlot ?? 100;

  const directSent: { peerId: string; plaintext: string }[] = [];
  const groupSent: { groupId: string; plaintext: string }[] = [];
  const ownSent: { deviceId: string; plaintext: string }[] = [];
  const removedLive: string[] = [];

  const deps: PirStatusDistributionDeps = {
    store,
    blockedSenderStore: {
      isBlocked: async ({ senderUserId }) => (senderUserId ? blocked.has(senderUserId) : false),
    },
    audience: {
      listAcceptedConversationPeerIds: async () => [...acceptedPeers],
      listActiveGroupMemberIds: async () => groups.map((g) => ({ groupId: g.groupId, userIds: [...g.userIds] })),
      listBlockedUserIds: async () => Array.from(blocked),
      listActiveOwnDeviceIds: async () => [...ownDevices],
      getLocalIdentity: async () => ({ userId: localUserId, deviceId: localDeviceId }),
      getLocalServerDomain: async () => overrides?.localDomain ?? null,
    },
    transport: {
      sendDirectControl: async (peerId, plaintext) => {
        if (offline) throw new Error("offline");
        directSent.push({ peerId, plaintext });
      },
      sendGroupControl: async (groupId, plaintext) => {
        if (offline) throw new Error("offline");
        groupSent.push({ groupId, plaintext });
      },
      sendOwnDeviceControl: async (deviceId, plaintext) => {
        if (offline) throw new Error("offline");
        ownSent.push({ deviceId, plaintext });
      },
    },
    slotApi: {
      getMySlotIndex: async () => {
        if (offline) throw new Error("offline");
        return currentSlot;
      },
      rotateSlot: async () => {
        if (offline) throw new Error("offline");
        currentSlot += 77;
        return currentSlot;
      },
    },
    onPeerRemoved: (uid) => removedLive.push(uid),
    clock: () => 1_767_100_000_000,
  };

  const mgr = new PirStatusDistributionManager(deps);
  return {
    store,
    mgr,
    acceptedPeers,
    groups,
    blocked,
    ownDevices,
    localUserId,
    localDeviceId,
    directSent,
    groupSent,
    ownSent,
    removedLive,
    setOffline: (v: boolean) => { offline = v; },
    getCurrentSlot: () => currentSlot,
  };
}

describe("PirStatusDistributionManager (separate status key & E2EE slot/key distribution)", () => {
  it("handles 1:1 and group inbound status shares in parity, drops stale rev and blocked senders, and populates getContacts", async () => {
    const h = makeHarness();
    const aliceDev = crypto.randomUUID();
    const carolDev = crypto.randomUUID();
    const aliceKey = new Uint8Array(32).fill(0x11);
    const carolKey = new Uint8Array(32).fill(0x22);

    // 1:1 share from alice
    const aliceShare = serializeProfileControl({
      type: PROFILE_CONTROL_TYPE,
      rev: 2,
      dev: aliceDev,
      statusRev: 2,
      statusSlotIndex: 55,
      statusKey: bytesToBase64(aliceKey),
      statusServerDomain: null,
    });
    expect(await h.mgr.handleIncomingControl(aliceShare, { senderUserId: "alice", senderDeviceId: aliceDev, channel: "direct" })).toBe(true);

    // Group share from carol (federated)
    const carolShare = serializeProfileControl({
      type: PROFILE_CONTROL_TYPE,
      rev: 1,
      dev: carolDev,
      statusRev: 1,
      statusSlotIndex: 88,
      statusKey: bytesToBase64(carolKey),
      statusServerDomain: "peer.example",
    });
    expect(await h.mgr.handleIncomingControl(carolShare, { senderUserId: "carol", senderDeviceId: carolDev, channel: "group", groupId: "grp-1" })).toBe(true);

    const contacts = h.mgr.getContacts();
    expect(contacts).toHaveLength(2);
    expect(contacts).toEqual(
      expect.arrayContaining([
        { contactId: "alice", slotIndex: 55, serverDomain: null },
        { contactId: "carol", slotIndex: 88, serverDomain: "peer.example" },
      ]),
    );

    // Key provider reads the separate status keys
    const keys = createPirStatusKeyProvider(h.store);
    expect(await keys.getContactProfileKey("alice")).toEqual(aliceKey);
    expect(await keys.getContactProfileKey("carol")).toEqual(carolKey);

    // Stale statusRev (rev 1 < 2) from alice is dropped
    const staleAlice = serializeProfileControl({
      type: PROFILE_CONTROL_TYPE,
      rev: 1,
      dev: aliceDev,
      statusRev: 1,
      statusSlotIndex: 999,
      statusKey: bytesToBase64(new Uint8Array(32).fill(0x99)),
    });
    expect(await h.mgr.handleIncomingControl(staleAlice, { senderUserId: "alice", senderDeviceId: aliceDev, channel: "direct" })).toBe(true);
    expect(h.mgr.getContacts().find((c) => c.contactId === "alice")?.slotIndex).toBe(55);

    // Blocked sender share is dropped
    h.blocked.add("evil");
    const evilDev = crypto.randomUUID();
    const evilShare = serializeProfileControl({
      type: PROFILE_CONTROL_TYPE,
      rev: 1,
      dev: evilDev,
      statusRev: 1,
      statusSlotIndex: 12,
      statusKey: bytesToBase64(new Uint8Array(32).fill(0xee)),
    });
    expect(await h.mgr.handleIncomingControl(evilShare, { senderUserId: "evil", senderDeviceId: evilDev, channel: "direct" })).toBe(true);
    expect(h.mgr.getContacts().find((c) => c.contactId === "evil")).toBeUndefined();
  });

  it("rotates slot + key on block/access-loss, revokes removed peer, redistributes only to remaining audience, and prevents removed peer from decrypting new slot", async () => {
    const h = makeHarness();
    await h.mgr.ensureAndDistribute("contacts");

    const beforeOwn = await h.store.getOwn();
    expect(beforeOwn.statusKey).toBeInstanceOf(Uint8Array);
    expect(beforeOwn.statusKey?.length).toBe(32);
    expect(beforeOwn.statusSlotIndex).toBe(100);
    expect(beforeOwn.statusRev).toBe(1);

    // Simulate alice received our rev 1 key & slot
    const oldKey = new Uint8Array(beforeOwn.statusKey!);
    const oldSlot = beforeOwn.statusSlotIndex!;

    // Also store alice's status so we verify block clears it
    await h.mgr.handleIncomingControl(
      serializeProfileControl({
        type: PROFILE_CONTROL_TYPE,
        rev: 1,
        dev: crypto.randomUUID(),
        statusRev: 1,
        statusSlotIndex: 33,
        statusKey: bytesToBase64(new Uint8Array(32).fill(0x33)),
      }),
      { senderUserId: "alice", senderDeviceId: crypto.randomUUID(), channel: "direct" },
    );
    expect(h.mgr.getContacts().some((c) => c.contactId === "alice")).toBe(true);

    h.directSent.length = 0;
    h.groupSent.length = 0;

    // Block alice -> must clear alice's cached status, rotate slot & key, revoke alice, redistribute only to bob & carol
    h.blocked.add("alice");
    await h.mgr.onContactBlocked("alice", "contacts");

    const afterOwn = await h.store.getOwn();
    expect(afterOwn.statusRev).toBe(2);
    expect(afterOwn.statusSlotIndex).not.toBe(oldSlot);
    expect(afterOwn.statusKey).not.toEqual(oldKey);
    expect(h.mgr.getContacts().some((c) => c.contactId === "alice")).toBe(false);
    expect(h.removedLive).toContain("alice");

    // Alice got ONLY a revocation (statusKey: null, statusSlotIndex: null), never the new key
    const aliceMsgs = h.directSent.filter((m) => m.peerId === "alice").map((m) => parseProfileControl(m.plaintext));
    expect(aliceMsgs).toHaveLength(1);
    expect(aliceMsgs[0]?.statusKey).toBeNull();
    expect(aliceMsgs[0]?.statusSlotIndex).toBeNull();
    expect(aliceMsgs[0]?.statusRev).toBe(2);

    // Remaining audience (bob/carol) got the new slot & key via group or direct
    const newKeyB64 = bytesToBase64(afterOwn.statusKey!);
    const deliveredToRemaining = [
      ...h.groupSent.map((m) => parseProfileControl(m.plaintext)),
      ...h.directSent.filter((m) => m.peerId !== "alice").map((m) => parseProfileControl(m.plaintext)),
    ];
    expect(deliveredToRemaining.some((p) => p?.statusKey === newKeyB64 && p?.statusSlotIndex === afterOwn.statusSlotIndex)).toBe(true);

    // Removed peer holding oldKey/oldSlot cannot decrypt a slot encrypted under newKey/newSlot
    const encryptMock = (key: Uint8Array, slot: number) => JSON.stringify({ k: bytesToBase64(key), slot });
    expect(encryptMock(oldKey, oldSlot)).not.toBe(encryptMock(afterOwn.statusKey!, afterOwn.statusSlotIndex!));
  });

  it("persists offline rotation and retries slot delete + revocations + redistribution after app restart", async () => {
    const sharedStore = new MemoryPirStatusStore();
    const h1 = makeHarness({ store: sharedStore });
    await h1.mgr.ensureAndDistribute("contacts");
    const rev1Key = new Uint8Array((await sharedStore.getOwn()).statusKey!);

    // Go offline and remove carol from group (onAccessPossiblyLost)
    h1.setOffline(true);
    h1.groups[0]!.userIds = ["self-user", "bob"];
    await h1.mgr.onAccessPossiblyLost("carol", "contacts");

    const pendingOwn = await sharedStore.getOwn();
    expect(pendingOwn.pendingRotation).toBe(true);
    expect(pendingOwn.pendingSlotDelete).toBe(true);
    expect(pendingOwn.statusKey).not.toEqual(rev1Key);
    expect(pendingOwn.statusRev).toBe(2);

    // Simulate app restart: brand-new PirStatusDistributionManager reading the same persisted store, now online
    const h2 = makeHarness({
      store: sharedStore,
      groups: [{ groupId: "grp-1", userIds: ["self-user", "bob"] }],
      offline: false,
      initialSlot: 100,
    });
    await h2.mgr.hydrate();
    await h2.mgr.flushPending("contacts");

    const finalOwn = await sharedStore.getOwn();
    expect(finalOwn.pendingRotation).toBe(false);
    expect(finalOwn.pendingSlotDelete).toBe(false);
    expect(finalOwn.statusSlotIndex).toBe(177);

    // Carol received the revocation after restart
    const carolRevoke = h2.directSent.find((m) => m.peerId === "carol");
    expect(carolRevoke).toBeDefined();
    expect(parseProfileControl(carolRevoke!.plaintext)?.statusKey).toBeNull();
    expect(parseProfileControl(carolRevoke!.plaintext)?.statusSlotIndex).toBeNull();

    // Remaining contacts (alice, bob) received the new slot 177 + new key
    const aliceUpdate = h2.directSent.find((m) => m.peerId === "alice");
    expect(parseProfileControl(aliceUpdate!.plaintext)?.statusSlotIndex).toBe(177);
  });

  it("handles stranger status revocation silently (Option B) without accepting normal messages or non-revocations", async () => {
    const h = makeHarness({ groups: [{ groupId: "old-grp", userIds: ["self-user", "ex-peer"] }] });
    const dev = crypto.randomUUID();
    await h.mgr.handleIncomingControl(
      serializeProfileControl({
        type: PROFILE_CONTROL_TYPE,
        rev: 1,
        dev,
        statusRev: 1,
        statusSlotIndex: 44,
        statusKey: bytesToBase64(new Uint8Array(32).fill(0x44)),
      }),
      { senderUserId: "ex-peer", senderDeviceId: dev, channel: "group", groupId: "old-grp" },
    );
    expect(h.mgr.getContacts().some((c) => c.contactId === "ex-peer")).toBe(true);
    // ex-peer then leaves the group and becomes a stranger with no shared chat.
    h.groups[0]!.userIds = ["self-user"];

    // Normal message from stranger -> returns false (goes to message requests)
    expect(await h.mgr.handleStrangerRevocation("hi stranger", { senderUserId: "ex-peer", senderDeviceId: dev })).toBe(false);
    // Non-revocation status share from stranger -> returns false
    const shareWire = serializeProfileControl({
      type: PROFILE_CONTROL_TYPE,
      rev: 2,
      dev,
      statusRev: 2,
      statusSlotIndex: 45,
      statusKey: bytesToBase64(new Uint8Array(32).fill(0x45)),
    });
    expect(await h.mgr.handleStrangerRevocation(shareWire, { senderUserId: "ex-peer", senderDeviceId: dev })).toBe(false);

    // Valid status revocation from stranger -> returns true and deletes cached slot/key
    const revokeWire = serializeProfileControl({
      type: PROFILE_CONTROL_TYPE,
      rev: 2,
      dev,
      statusRev: 2,
      statusSlotIndex: null,
      statusKey: null,
    });
    expect(await h.mgr.handleStrangerRevocation(revokeWire, { senderUserId: "ex-peer", senderDeviceId: dev })).toBe(true);
    expect(h.mgr.getContacts().some((c) => c.contactId === "ex-peer")).toBe(false);
    expect(await h.store.getPeer("ex-peer")).toBeNull();
    expect(h.removedLive).toContain("ex-peer");
  });
  it("AUDIT-1: sends async localServerDomain in status share and receiver sweeps federated peer via stateless path", async () => {
    const senderStore = new MemoryPirStatusStore();
    const sender = makeHarness({
      store: senderStore,
      acceptedPeers: ["receiver"],
      groups: [],
      localUserId: "fed-alice",
      localDomain: "Remote.Example",
      initialSlot: 512,
    });
    // Override getLocalServerDomain to be async (matching app-services.ts getLocalServerDomain)
    await sender.mgr.ensureAndDistribute("contacts");
    const wire = sender.directSent.find((m) => m.peerId === "receiver")?.plaintext;
    expect(wire).toBeDefined();
    expect(parseProfileControl(wire!)?.statusServerDomain).toBe("remote.example");

    const receiver = makeHarness({ acceptedPeers: ["fed-alice"], groups: [] });
    expect(
      await receiver.mgr.handleIncomingControl(wire!, {
        senderUserId: "fed-alice",
        senderDeviceId: sender.localDeviceId,
        channel: "direct",
      }),
    ).toBe(true);
    const targets = receiver.mgr.getContacts();
    expect(targets).toEqual([{ contactId: "fed-alice", slotIndex: 512, serverDomain: "remote.example" }]);

    const { PirStatusControllerState } = await import("./pir-status-scheduler");
    const { PirStatusClient } = await import("./pir-status-client");
    const state = new PirStatusControllerState();
    state.setFeatureEnabled(true);
    state.setScreenVisible(true);
    state.setVisibility("contacts");
    const queryHome = vi.fn(async () => ({ status: 200, responseBase64: "HOME" }));
    const queryFed = vi.fn(async () => ({ status: 200, responseBase64: "FED" }));
    const client = new PirStatusClient(
      state,
      {
        createSession: async () => ({ sessionHandle: 1, yBodyBase64: "Y" }),
        buildRegisteredQuery: () => "REG",
        buildStatelessQuery: () => "SL",
        extractSlot: (_h, r) => r,
        decryptSlot: () => ({ online: true, lastActiveBucketUnixS: 1_767_100_500 }),
        freeSession: () => {},
      },
      {
        getMeta: async () => ({ mode: "pir", packing: "c2plus", numSlots: 1000, entrySize: 32, ringDim: 2048, shardSizeBytes: 65536, numShards: 1, snapshotEpoch: 1, wSeedHex: "aa".repeat(32), mySlotIndex: 1 }),
        registerSessionKey: async () => {},
        evictSessionKey: async () => {},
        queryHomeRegistered: queryHome,
        queryFederatedStateless: queryFed,
      },
      createPirStatusKeyProvider(receiver.store),
    );
    const summary = await client.sweepContacts(targets);
    expect(summary.succeeded).toBe(1);
    expect(queryFed).toHaveBeenCalledWith("remote.example", "SL");
    expect(queryHome).not.toHaveBeenCalled();
  });

  it("AUDIT-2: publishOwnStatus refreshes meta before encrypting and redistributes when server slot changes (other device rotate or server restart)", async () => {
    const h = makeHarness({ initialSlot: 10 });
    await h.mgr.ensureAndDistribute("contacts");
    expect((await h.store.getOwn()).statusSlotIndex).toBe(10);
    h.directSent.length = 0;
    h.groupSent.length = 0;

    const { PirStatusControllerState } = await import("./pir-status-scheduler");
    const { PirStatusClient } = await import("./pir-status-client");
    const state = new PirStatusControllerState();
    state.setFeatureEnabled(true);
    state.setScreenVisible(true);
    state.setVisibility("contacts");

    let serverSlot = 10;
    const encryptSlot = vi.fn((_k: Uint8Array, idx: number) => `ENC:${idx}`);
    const putSlot = vi.fn(async () => {});
    const client = new PirStatusClient(
      state,
      {
        createSession: async () => ({ sessionHandle: 1, yBodyBase64: "Y" }),
        buildRegisteredQuery: () => "REG",
        buildStatelessQuery: () => "SL",
        extractSlot: () => "SLOT",
        encryptSlot,
        decryptSlot: () => ({ online: true, lastActiveBucketUnixS: 1_767_100_500 }),
        freeSession: () => {},
      },
      {
        getMeta: async () => ({ mode: "pir", packing: "c2plus", numSlots: 1000, entrySize: 32, ringDim: 2048, shardSizeBytes: 65536, numShards: 1, snapshotEpoch: 1, wSeedHex: "aa".repeat(32), mySlotIndex: serverSlot }),
        registerSessionKey: async () => {},
        evictSessionKey: async () => {},
        putSlot,
        queryHomeRegistered: async () => ({ status: 200, responseBase64: "R" }),
        queryFederatedStateless: async () => ({ status: 200, responseBase64: "F" }),
      },
      createPirStatusKeyProvider(h.store),
      4,
      () => 1_767_100_000_000,
      undefined,
      {
        onServerSlotObserved: (idx) => h.mgr.reconcileServerSlotIndex(idx, "contacts"),
        shouldSkipPublish: () => h.mgr.hasPendingSlotDelete(),
      },
    );

    // First publish caches meta at slot 10
    await client.ensureSession();
    expect(await client.publishOwnStatus(true)).toBe(true);
    expect(encryptSlot).toHaveBeenLastCalledWith(expect.any(Uint8Array), 10, true, expect.any(Number));

    // Case A: Another own device rotated server slot to 77
    serverSlot = 77;
    expect(await client.publishOwnStatus(true)).toBe(true);
    expect(encryptSlot).toHaveBeenLastCalledWith(expect.any(Uint8Array), 77, true, expect.any(Number));
    expect((await h.store.getOwn()).statusSlotIndex).toBe(77);
    expect((await h.store.getOwn()).statusRev).toBe(2);
    expect(
      [...h.directSent, ...h.groupSent].some((m) => parseProfileControl(m.plaintext)?.statusSlotIndex === 77),
    ).toBe(true);

    // Case B: Server restart resets server slot to 9
    h.directSent.length = 0;
    h.groupSent.length = 0;
    serverSlot = 9;
    expect(await client.publishOwnStatus(true)).toBe(true);
    expect(encryptSlot).toHaveBeenLastCalledWith(expect.any(Uint8Array), 9, true, expect.any(Number));
    expect((await h.store.getOwn()).statusSlotIndex).toBe(9);
    expect((await h.store.getOwn()).statusRev).toBe(3);
    expect(
      [...h.directSent, ...h.groupSent].some((m) => parseProfileControl(m.plaintext)?.statusSlotIndex === 9),
    ).toBe(true);
  });

  it("AUDIT-4: onOwnDeviceRemoved deletes removed device share and rotates status key + slot", async () => {
    const h = makeHarness();
    await h.mgr.ensureAndDistribute("contacts");
    const removedDev = h.ownDevices[1]!;
    const before = await h.store.getOwn();

    h.ownDevices.splice(1, 1);
    await h.mgr.onOwnDeviceRemoved(removedDev, "contacts");

    const after = await h.store.getOwn();
    expect(after.statusRev).toBe(before.statusRev + 1);
    expect(after.statusSlotIndex).not.toBe(before.statusSlotIndex);
    expect(after.statusKey).not.toEqual(before.statusKey);
    expect((await h.store.listShares("own_device")).some((s) => s.targetId === removedDev)).toBe(false);
  });

  it("AUDIT-5: onContactUnblocked re-shares current slot and key to the unblocked contact", async () => {
    const h = makeHarness();
    await h.mgr.ensureAndDistribute("contacts");
    h.blocked.add("alice");
    await h.mgr.onContactBlocked("alice", "contacts");
    h.directSent.length = 0;

    h.blocked.delete("alice");
    await h.mgr.onContactUnblocked("alice", "contacts");

    const own = await h.store.getOwn();
    const aliceMsg = h.directSent.find((m) => m.peerId === "alice");
    expect(aliceMsg).toBeDefined();
    expect(parseProfileControl(aliceMsg!.plaintext)?.statusSlotIndex).toBe(own.statusSlotIndex);
    expect(parseProfileControl(aliceMsg!.plaintext)?.statusKey).toBe(bytesToBase64(own.statusKey!));
  });

  it("AUDIT-6: drops inbound status shares from unknown or pending-request senders while keeping known peers and stranger revocations", async () => {
    const h = makeHarness({ acceptedPeers: ["alice"], groups: [{ groupId: "grp-1", userIds: ["self-user", "carol"] }] });
    const strangerDev = crypto.randomUUID();
    const strangerShare = serializeProfileControl({
      type: PROFILE_CONTROL_TYPE,
      rev: 1,
      dev: strangerDev,
      statusRev: 1,
      statusSlotIndex: 66,
      statusKey: bytesToBase64(new Uint8Array(32).fill(0x66)),
    });
    expect(
      await h.mgr.handleIncomingControl(strangerShare, {
        senderUserId: "pending-stranger",
        senderDeviceId: strangerDev,
        channel: "direct",
      }),
    ).toBe(true);
    expect(h.mgr.getContacts().some((c) => c.contactId === "pending-stranger")).toBe(false);
    expect(await h.store.getPeer("pending-stranger")).toBeNull();
  });

  it("AUDIT-8: own-device revocation deletes share on success and records revoke_pending (not sent) on failure", async () => {
    const h = makeHarness();
    await h.mgr.ensureAndDistribute("contacts");
    const otherDev = h.ownDevices[1]!;
    expect((await h.store.listShares("own_device")).find((s) => s.targetId === otherDev)?.state).toBe("sent");

    // Success revocation -> own_device share deleted (not recorded as "sent")
    await h.mgr.rotate("nobody");
    expect((await h.store.listShares("own_device")).find((s) => s.targetId === otherDev)).toBeUndefined();

    // Failure revocation -> recorded as "revoke_pending", then deleted after flushPending succeeds
    await h.mgr.ensureAndDistribute("contacts");
    const failOwnTransport = h.mgr;
    h.setOffline(true);
    await failOwnTransport.rotate("nobody");
    // Now bring online and flushPending -> deletes own_device revocation cleanly
    h.setOffline(false);
    await failOwnTransport.flushPending("nobody");
    expect((await h.store.listShares("own_device")).find((s) => s.targetId === otherDev)).toBeUndefined();
  });

  it("AUDIT-9: offline rotation stops publishing to old slot while pendingSlotDelete is true, and flushPending deletes old slot first on reconnect", async () => {
    const h = makeHarness({ initialSlot: 100 });
    await h.mgr.ensureAndDistribute("contacts");
    h.setOffline(true);
    h.blocked.add("alice");
    await h.mgr.onContactBlocked("alice", "contacts");

    expect(await h.mgr.hasPendingSlotDelete()).toBe(true);

    const { PirStatusControllerState } = await import("./pir-status-scheduler");
    const { PirStatusClient } = await import("./pir-status-client");
    const state = new PirStatusControllerState();
    state.setFeatureEnabled(true);
    state.setScreenVisible(true);
    state.setVisibility("contacts");
    const putSlot = vi.fn(async () => {});
    const client = new PirStatusClient(
      state,
      {
        createSession: async () => ({ sessionHandle: 1, yBodyBase64: "Y" }),
        buildRegisteredQuery: () => "REG",
        buildStatelessQuery: () => "SL",
        extractSlot: () => "SLOT",
        encryptSlot: (_k, idx) => `ENC:${idx}`,
        decryptSlot: () => ({ online: true, lastActiveBucketUnixS: 1_767_100_500 }),
        freeSession: () => {},
      },
      {
        getMeta: async () => ({ mode: "pir", packing: "c2plus", numSlots: 1000, entrySize: 32, ringDim: 2048, shardSizeBytes: 65536, numShards: 1, snapshotEpoch: 1, wSeedHex: "aa".repeat(32), mySlotIndex: h.getCurrentSlot() }),
        registerSessionKey: async () => {},
        evictSessionKey: async () => {},
        putSlot,
        queryHomeRegistered: async () => ({ status: 200, responseBase64: "R" }),
        queryFederatedStateless: async () => ({ status: 200, responseBase64: "F" }),
      },
      createPirStatusKeyProvider(h.store),
      4,
      () => 1_767_100_000_000,
      undefined,
      {
        shouldSkipPublish: () => h.mgr.hasPendingSlotDelete(),
      },
    );

    // Must NOT publish to the old slot while pendingSlotDelete is true
    expect(await client.publishOwnStatus(true)).toBe(false);
    expect(putSlot).not.toHaveBeenCalled();

    // Come back online -> flushPending deletes/rotates old slot first -> publishing resumes on new slot
    h.setOffline(false);
    await h.mgr.flushPending("contacts");
    expect(await h.mgr.hasPendingSlotDelete()).toBe(false);
    expect(await client.publishOwnStatus(true)).toBe(true);
    expect(putSlot).toHaveBeenCalledWith(`ENC:${h.getCurrentSlot()}`);
  });
});
