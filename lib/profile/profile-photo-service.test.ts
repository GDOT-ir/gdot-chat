import { describe, expect, it } from "vitest";
import { MemoryBlockedSenderStore } from "@/lib/db/blocked-sender-store";
import { MemoryProfilePhotoStore } from "@/lib/db/profile-photo-store";
import { MemoryProfilePhotoFileStore } from "@/lib/profile/profile-photo-file-store";
import { parseProfileControl } from "@/lib/protocol/profile-payload";
import { ProfilePhotoService } from "./profile-photo-service";

function makeMinimalJpeg(width = 64, height = 64, withExif = false): Uint8Array {
  const soi = [0xff, 0xd8];
  const app0 = [0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00];
  const exif = withExif
    ? [0xff, 0xe1, 0x00, 0x10, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00, 0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08]
    : [];
  const sof0 = [
    0xff, 0xc0, 0x00, 0x0b, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x01, 0x01, 0x11, 0x00,
  ];
  const sos = [0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x00];
  const eoi = [0xff, 0xd9];
  return new Uint8Array([...soi, ...app0, ...exif, ...sof0, ...sos, ...eoi]);
}


function createHarness() {
  const selfUserId = crypto.randomUUID();
  const selfDeviceId = crypto.randomUUID();
  const ownDevice2 = crypto.randomUUID();
  const acceptedContact = crypto.randomUUID();
  const groupOnlyPeer = crypto.randomUUID();
  const requestSender = crypto.randomUUID();
  const blockedInGroup = crypto.randomUUID();
  const cleanGroupId = crypto.randomUUID();
  const mixedGroupId = crypto.randomUUID();

  const store = new MemoryProfilePhotoStore();
  const files = new MemoryProfilePhotoFileStore();
  const blockedSenderStore = new MemoryBlockedSenderStore();
  const serverBlobs = new Map<string, Uint8Array>();
  let localDisplayName = "Arian";

  const sentDirect: { peerUserId: string; plaintext: string }[] = [];
  const sentGroup: { groupId: string; plaintext: string }[] = [];
  const sentOwn: { deviceId: string; plaintext: string }[] = [];
  let deleteCalls = 0;

  let activeGroups: { groupId: string; memberUserIds: string[] }[] = [
    { groupId: cleanGroupId, memberUserIds: [selfUserId, groupOnlyPeer] },
  ];

  const svc = new ProfilePhotoService({
    store,
    profileStore: {
      get: async () => ({ displayName: localDisplayName, bio: "secret bio", phoneE164: "+98912", birthday: "2007-01-01" }),
      save: async (p) => {
        if (p.displayName !== undefined) localDisplayName = p.displayName;
      },
    },
    api: {
      upload: async (blobId, bytes, _prev, tokenHash) => {
        if (!tokenHash) throw new Error("400 missing hash");
        serverBlobs.clear();
        serverBlobs.set(blobId, new Uint8Array(bytes));
        return { blobId, sizeBytes: bytes.length, updatedAt: new Date().toISOString() };
      },
      deleteOwn: async () => {
        deleteCalls++;
        serverBlobs.clear();
      },
      downloadAnonymous: async (blobId, token) => {
        if (!token) throw new Error("404");
        const b = serverBlobs.get(blobId);
        if (!b) throw new Error("404");
        return new Uint8Array(b);
      },
      downloadFederated: async (_d, blobId) => {
        const b = serverBlobs.get(blobId);
        if (!b) throw new Error("404");
        return new Uint8Array(b);
      },
    },
    files,
    blockedSenderStore,
    audience: {
      listAcceptedPeerUserIds: async () => [acceptedContact],
      listActiveGroups: async () => activeGroups,
      listPendingMessageRequestUserIds: async () => [requestSender],
      listActiveOwnDeviceIds: async () => [selfDeviceId, ownDevice2],
      getLocalIdentity: async () => ({ userId: selfUserId, deviceId: selfDeviceId }),
    },
    transport: {
      sendDirectControl: async (peerUserId, plaintext) => {
        sentDirect.push({ peerUserId, plaintext });
      },
      sendGroupControl: async (groupId, plaintext) => {
        sentGroup.push({ groupId, plaintext });
      },
      sendOwnDeviceControl: async (deviceId, plaintext) => {
        sentOwn.push({ deviceId, plaintext });
      },
    },
  });

  return {
    svc,
    store,
    files,
    blockedSenderStore,
    serverBlobs,
    sentDirect,
    sentGroup,
    sentOwn,
    selfUserId,
    selfDeviceId,
    ownDevice2,
    acceptedContact,
    groupOnlyPeer,
    requestSender,
    blockedInGroup,
    cleanGroupId,
    mixedGroupId,
    setActiveGroups: (g: { groupId: string; memberUserIds: string[] }[]) => {
      activeGroups = g;
    },
    getDeleteCalls: () => deleteCalls,
  };
}

describe("ProfilePhotoService", () => {
  it("enforces all 4 visibility modes, rotates on narrowing, and excludes blocked group members", async () => {
    const h = createHarness();
    const img = makeMinimalJpeg(256, 256, false);
    const prev = makeMinimalJpeg(32, 32, false);

    // Default mode: chats_and_groups -> acceptedContact (direct) + cleanGroup (group), NOT requestSender
    const rec1 = await h.svc.setPreparedPhoto(img, prev);
    expect(rec1.visibility).toBe("chats_and_groups");
    expect(h.sentDirect.map((s) => s.peerUserId)).toContain(h.acceptedContact);
    expect(h.sentDirect.map((s) => s.peerUserId)).not.toContain(h.requestSender);
    expect(h.sentGroup.map((s) => s.groupId)).toContain(h.cleanGroupId);
    expect(h.sentOwn.map((s) => s.deviceId)).toContain(h.ownDevice2);

    // Narrow to 'chats': rotates profile key & blobId, sends revocation to groupOnlyPeer
    h.sentDirect.length = 0;
    h.sentGroup.length = 0;
    const rec2 = await h.svc.setVisibility("chats");
    expect(rec2.blobId).not.toBe(rec1.blobId);
    expect(rec2.profileKey).not.toEqual(rec1.profileKey);
    const revokeMsg = h.sentDirect.find((s) => s.peerUserId === h.groupOnlyPeer);
    expect(revokeMsg).toBeDefined();
    expect(parseProfileControl(revokeMsg!.plaintext)?.key).toBeNull();

    // Narrow to 'nobody': deletes server blob
    const rec3 = await h.svc.setVisibility("nobody");
    expect(h.serverBlobs.size).toBe(0);
    expect(h.getDeleteCalls()).toBeGreaterThan(0);
    expect(rec3.visibility).toBe("nobody");

    // Widen to 'chats_groups_requests': uploads without rotating, includes requestSender
    h.sentDirect.length = 0;
    await h.svc.setVisibility("chats_groups_requests");
    expect(h.serverBlobs.size).toBe(1);
    expect(h.sentDirect.map((s) => s.peerUserId)).toContain(h.requestSender);

    // Group containing a blocked user: never sends over group sender-key channel, falls back to pairwise direct
    await h.blockedSenderStore.block({ senderUserId: h.blockedInGroup, blockedAtMs: Date.now() });
    h.setActiveGroups([{ groupId: h.mixedGroupId, memberUserIds: [h.selfUserId, h.groupOnlyPeer, h.blockedInGroup] }]);
    h.sentDirect.length = 0;
    h.sentGroup.length = 0;
    await h.svc.onContactBlocked(h.blockedInGroup);
    expect(h.sentGroup).toHaveLength(0);
    expect(h.sentDirect.map((s) => s.peerUserId)).toContain(h.groupOnlyPeer);
    expect(h.sentDirect.map((s) => s.peerUserId)).not.toContain(h.blockedInGroup);
  });

  it("shares display name only when Share my name is ON and rotates when turned OFF", async () => {
    const h = createHarness();
    const img = makeMinimalJpeg(128, 128, false);
    const prev = makeMinimalJpeg(32, 32, false);

    await h.svc.setPreparedPhoto(img, prev);
    const initialMsg = parseProfileControl(h.sentDirect[0]!.plaintext)!;
    expect(initialMsg.name).toBeNull();

    h.sentDirect.length = 0;
    const withName = await h.svc.setShareName(true);
    const nameMsg = parseProfileControl(h.sentDirect[0]!.plaintext)!;
    expect(nameMsg.name).toBeTruthy();

    // Turning OFF rotates key and omits name
    h.sentDirect.length = 0;
    const withoutName = await h.svc.setShareName(false);
    expect(withoutName.profileKey).not.toEqual(withName.profileKey);
    const afterOff = parseProfileControl(h.sentDirect[0]!.plaintext)!;
    expect(afterOff.name).toBeNull();
  });

  it("receives gdot.profile.v1, defers unknown senders, downloads accepted peers, and wipes on lock/signout", async () => {
    const sender = createHarness();
    const receiver = createHarness();
    const img = makeMinimalJpeg(256, 256, false);
    const prev = makeMinimalJpeg(32, 32, false);

    // Share server blob map between sender and receiver for round-trip
    await sender.svc.setShareName(true);
    await sender.svc.setPreparedPhoto(img, prev);
    const wire = sender.sentDirect.filter((s) => s.peerUserId === sender.acceptedContact).at(-1)!.plaintext;
    for (const [k, v] of sender.serverBlobs.entries()) receiver.serverBlobs.set(k, v);

    // Unknown sender -> deferred (does NOT auto-download full blob), preview & name still available
    const strangerId = crypto.randomUUID();
    const handled = await receiver.svc.handleIncomingControl(wire, {
      senderUserId: strangerId,
      senderDeviceId: sender.selfDeviceId,
      channel: "direct",
    });
    expect(handled).toBe(true);
    const peerDeferred = await receiver.svc.resolvePeerProfile(strangerId);
    expect(peerDeferred.state).toBe("deferred");
    expect(peerDeferred.fullPhotoBytes).toBeNull();
    expect(peerDeferred.previewBytes).not.toBeNull();
    expect(peerDeferred.displayName).toBe("Arian");

    // Accepted contact -> downloads and caches full photo
    await receiver.svc.handleIncomingControl(wire, {
      senderUserId: receiver.acceptedContact,
      senderDeviceId: sender.selfDeviceId,
      channel: "direct",
    });
    await receiver.svc.fetchPeerPhoto(receiver.acceptedContact);
    const peerReady = await receiver.svc.resolvePeerProfile(receiver.acceptedContact);
    expect(peerReady.state).toBe("ready");
    expect(peerReady.fullPhotoBytes).toEqual(img);

    // Lock clears RAM cache; wipeAll clears everything
    receiver.svc.clearOnLock();
    await receiver.svc.wipeAll();
    const afterWipe = await receiver.svc.resolvePeerProfile(receiver.acceptedContact);
    expect(afterWipe.state).toBe("none");
    expect(receiver.files.blobs.size).toBe(0);
  });
  it("audit regressions #5, #7, #8, #9, #10, #13", async () => {
    // #5: setShareName(false) with photo passes previousBlobId === old blobId (not null)
    const uploadPrevArgs: (string | null | undefined)[] = [];
    const h = createHarness();
    const origUpload = (h.svc as unknown as { deps: { api: { upload: (id: string, b: Uint8Array, prev: string | null | undefined, hash: string) => Promise<unknown> } } }).deps.api.upload;
    (h.svc as unknown as { deps: { api: { upload: (id: string, b: Uint8Array, prev: string | null | undefined, hash: string) => Promise<unknown> } } }).deps.api.upload = async (id, b, prev, hash) => {
      uploadPrevArgs.push(prev);
      return origUpload(id, b, prev, hash);
    };

    const img = makeMinimalJpeg(128, 128, false);
    const prev = makeMinimalJpeg(32, 32, false);
    await h.svc.setShareName(true);
    const withPhoto = await h.svc.setPreparedPhoto(img, prev);
    uploadPrevArgs.length = 0;
    await h.svc.setShareName(false);
    expect(uploadPrevArgs[0]).toBe(withPhoto.blobId);

    // #8: visibility widening bumps rev and sets authorDeviceId
    await h.svc.setVisibility("chats");
    const beforeWiden = await h.store.getOwn();
    const widened = await h.svc.setVisibility("chats_and_groups");
    expect(widened.rev).toBe(beforeWiden.rev + 1);
    expect(widened.authorDeviceId).toBe(h.selfDeviceId);

    // #9: stale own-device sync with blockedUserId is ignored (rev checked BEFORE applying block)
    const staleSync = JSON.stringify({
      type: "gdot.own.profile.v1",
      rev: 1,
      dev: h.ownDevice2,
      visibility: "chats",
      shareName: false,
      key: null,
      blockedUserId: h.acceptedContact,
    });
    await h.svc.handleOwnDeviceControl(staleSync, {
      senderUserId: h.selfUserId,
      senderDeviceId: h.ownDevice2,
      channel: "direct",
    });
    expect(await h.blockedSenderStore.isBlocked({ senderUserId: h.acceptedContact })).toBe(false);

    // #9: onContactUnblocked bumps rev before syncToOwnDevices
    const revBeforeUnblock = (await h.store.getOwn()).rev;
    await h.svc.onContactUnblocked(h.acceptedContact);
    expect((await h.store.getOwn()).rev).toBe(revBeforeUnblock + 1);

    // #7: flushPending retries pending user shares and clears ineligible ones
    await h.store.upsertShare({
      targetKind: "user",
      targetId: h.acceptedContact,
      rev: 1,
      state: "pending",
      updatedAt: Date.now(),
    });
    await h.store.upsertShare({
      targetKind: "user",
      targetId: crypto.randomUUID(),
      rev: 1,
      state: "pending",
      updatedAt: Date.now(),
    });
    h.sentDirect.length = 0;
    await h.svc.flushPending();
    expect(h.sentDirect.map((x) => x.peerUserId)).toContain(h.acceptedContact);
    const sharesAfter = await h.store.listShares("user");
    expect(sharesAfter.find((sh) => sh.targetId === h.acceptedContact)?.state).toBe("sent");
    expect(sharesAfter.some((sh) => sh.state === "pending")).toBe(false);

    // #13: fetchPeerPhoto discards stale download if peer row changed mid-flight
    const r = createHarness();
    const peerId = r.acceptedContact;
    await r.store.upsertPeer({
      userId: peerId,
      rev: 1,
      senderDeviceId: h.selfDeviceId,
      versionId: crypto.randomUUID(),
      profileKey: new Uint8Array(32).fill(5),
      blobId: crypto.randomUUID(),
      blobSha256: null,
      blobSize: 64,
      serverDomain: null,
      downloadToken: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      cipherPath: null,
      preview: null,
      displayName: null,
      state: "pending",
      updatedAt: Date.now(),
    });
    // Simulate peer deletion mid-download
    (r.svc as unknown as { deps: { api: { downloadAnonymous: () => Promise<Uint8Array> } } }).deps.api.downloadAnonymous = async () => {
      await r.store.deletePeer(peerId);
      return new Uint8Array(64);
    };
    const res = await r.svc.fetchPeerPhoto(peerId);
    expect(res).toBeNull();
    expect(await r.store.getPeer(peerId)).toBeNull();

    // #10: wipeAll deletes own & peer cipherPaths before store.clearAll()
    const deletedPaths: string[] = [];
    const origDel = h.files.deleteCiphertext.bind(h.files);
    h.files.deleteCiphertext = async (path: string) => {
      deletedPaths.push(path);
      return origDel(path);
    };
    const ownBeforeWipe = await h.store.getOwn();
    expect(ownBeforeWipe.cipherPath).toBeTruthy();
    await h.svc.wipeAll();
    expect(deletedPaths).toContain(ownBeforeWipe.cipherPath);
  });

  it("NEW-3: flushPending offline replace/rotation avoids 'none'/409, retries pending own_device shares, and calls syncToOwnDevices", async () => {
    const h = createHarness();
    const ownDevice2 = crypto.randomUUID();
    const img1 = makeMinimalJpeg(64, 64);
    const img2 = makeMinimalJpeg(80, 80);

    // Track server state with strict optimistic concurrency (matches real .NET ProfilePhotoService)
    let serverBlobId: string | null = null;
    let offline = false;
    const uploadHeaders: (string | null | undefined)[] = [];
    const ownSyncSent: { deviceId: string; plaintext: string }[] = [];
    let ownDeviceSendOffline = false;

    const svcDeps = (h.svc as unknown as {
      deps: {
        api: {
          upload: (blobId: string, bytes: Uint8Array, prev?: string | null) => Promise<{ blobId: string; sizeBytes: number; updatedAt: string }>;
          deleteOwn: () => Promise<void>;
        };
        audience: { listActiveOwnDeviceIds: () => Promise<string[]> };
        transport: { sendOwnDeviceControl: (devId: string, plaintext: string) => Promise<void> };
      };
    }).deps;

    svcDeps.audience.listActiveOwnDeviceIds = async () => [h.selfDeviceId, ownDevice2];
    svcDeps.transport.sendOwnDeviceControl = async (devId, plaintext) => {
      if (ownDeviceSendOffline) throw new Error("offline");
      ownSyncSent.push({ deviceId: devId, plaintext });
    };
    svcDeps.api.upload = async (blobId, bytes, prev) => {
      uploadHeaders.push(prev);
      if (offline) throw new Error("network offline");
      if (prev === null && serverBlobId !== null) {
        throw new Error("409 Conflict: Profile photo was updated by another device");
      }
      if (typeof prev === "string" && serverBlobId !== prev) {
        throw new Error("409 Conflict: Stale previousBlobId");
      }
      serverBlobId = blobId;
      h.serverBlobs.clear();
      h.serverBlobs.set(blobId, new Uint8Array(bytes));
      return { blobId, sizeBytes: bytes.length, updatedAt: new Date().toISOString() };
    };
    svcDeps.api.deleteOwn = async () => {
      if (offline) throw new Error("network offline");
      serverBlobId = null;
      h.serverBlobs.clear();
    };

    // 1. Initial upload online succeeds -> server holds blob1
    const first = await h.svc.setPreparedPhoto(img1, null);
    expect(first.pendingUpload).toBe(false);
    expect(serverBlobId).toBe(first.blobId);

    // 2. Go offline and replace photo -> upload fails (pendingUpload = true), own_device share saved as pending
    offline = true;
    ownDeviceSendOffline = true;
    ownSyncSent.length = 0;
    const second = await h.svc.setPreparedPhoto(img2, null);
    expect(second.pendingUpload).toBe(true);
    expect(serverBlobId).toBe(first.blobId); // old blob still on server!
    const ownSharesPending = await h.store.listShares("own_device");
    expect(ownSharesPending.some((s) => s.targetId === ownDevice2 && s.state === "pending")).toBe(true);

    // 3. Come back online and flushPending -> MUST NOT send previousBlobId=null ("none") while old blob exists!
    offline = false;
    ownDeviceSendOffline = false;
    uploadHeaders.length = 0;
    ownSyncSent.length = 0;
    await h.svc.flushPending();

    const afterFlush = await h.store.getOwn();
    expect(afterFlush.pendingUpload).toBe(false);
    expect(serverBlobId).toBe(second.blobId);
    // syncToOwnDevices must have been called after the retried upload succeeded
    expect(ownSyncSent.some((s) => s.deviceId === ownDevice2)).toBe(true);
    const ownSharesAfter = await h.store.listShares("own_device");
    expect(ownSharesAfter.find((s) => s.targetId === ownDevice2)?.state).toBe("sent");

    // 4. When pendingUpload is false, flushPending must still retry pending own_device shares
    await h.store.upsertShare({
      targetKind: "own_device",
      targetId: ownDevice2,
      rev: afterFlush.rev,
      state: "pending",
      updatedAt: Date.now(),
    });
    ownSyncSent.length = 0;
    await h.svc.flushPending();
    expect(ownSyncSent.some((s) => s.deviceId === ownDevice2)).toBe(true);
    expect((await h.store.listShares("own_device")).find((s) => s.targetId === ownDevice2)?.state).toBe("sent");
  });

  it("R3-1: offline revoking rotation persists pendingRotation and flushPending sends key:null to excluded peers (also after restart)", async () => {
    type Deps = {
      api: { upload: (b: string, x: Uint8Array, p: string | null | undefined, hash: string) => Promise<{ blobId: string; sizeBytes: number; updatedAt: string }>; deleteOwn: () => Promise<void> };
      store: import("@/lib/db/profile-photo-store").IProfilePhotoStore;
      files: unknown;
      audience: Record<string, unknown>;
      transport: Record<string, unknown>;
    };
    const scenarios: { name: string; run: (h: ReturnType<typeof createHarness>) => Promise<unknown>; excluded: (h: ReturnType<typeof createHarness>) => string }[] = [
      { name: "narrow visibility", run: (h) => h.svc.setVisibility("chats"), excluded: (h) => h.groupOnlyPeer },
      {
        name: "leave group",
        run: async (h) => {
          h.setActiveGroups([]);
          await h.svc.onAccessPossiblyLost(h.groupOnlyPeer);
        },
        excluded: (h) => h.groupOnlyPeer,
      },
      {
        // Name-only profile (no photo): turning Share my name off leaves nothing to share → key:null.
        name: "turn off Share my name",
        run: (h) => h.svc.setShareName(false),
        excluded: (h) => h.requestSender,
      },
    ];
    for (const sc of scenarios) {
      for (const restart of [false, true]) {
        const h = createHarness();
        await h.svc.setPreparedPhoto(makeMinimalJpeg(64, 64), null);
        if (sc.name === "turn off Share my name") {
          await h.svc.setShareName(true);
          // A previously shared peer who is no longer eligible (e.g. request expired earlier).
          await h.store.upsertShare({ targetKind: "user", targetId: h.requestSender, rev: 1, state: "sent", updatedAt: Date.now() });
        }
        const deps = (h.svc as unknown as { deps: Deps }).deps;
        const realUpload = deps.api.upload;
        const realDelete = deps.api.deleteOwn;
        let offline = true;
        deps.api.upload = async (b, x, p, hash) => {
          if (offline) throw new Error("offline");
          return realUpload(b, x, p, hash);
        };
        deps.api.deleteOwn = async () => {
          if (offline) throw new Error("offline");
          return realDelete();
        };
        await sc.run(h);
        const rotated = await h.store.getOwn();
        expect(rotated.pendingRotation, `${sc.name}: pendingRotation persisted`).toBe(true);

        let svc = h.svc;
        if (restart) {
          // Simulate app restart: a fresh service over the same persisted store/files, no in-memory state.
          svc = new ProfilePhotoService({ ...(deps as object) } as never);
        }
        offline = false;
        h.sentDirect.length = 0;
        h.sentGroup.length = 0;
        await svc.flushPending();
        const target = sc.excluded(h);
        const rev = h.sentDirect.find((s) => s.peerUserId === target && parseProfileControl(s.plaintext)?.key === null);
        expect(rev, `${sc.name} restart=${restart}: excluded peer ${target} must receive key:null`).toBeDefined();
        expect((await h.store.getOwn()).pendingRotation).toBe(false);
      }
    }
  });

  it("R3-3: flushPending with pendingUpload but no local ciphertext (name-only) clears pendingUpload and retries pending shares", async () => {
    const h = createHarness();
    await h.svc.setShareName(true);
    const own = await h.store.getOwn();
    expect(own.profileKey).toBeTruthy();
    expect(own.cipherPath).toBeNull();
    await h.store.saveOwn({ ...own, pendingUpload: true });
    await h.store.upsertShare({ targetKind: "user", targetId: h.acceptedContact, rev: own.rev, state: "pending", updatedAt: Date.now() });
    h.sentDirect.length = 0;
    await h.svc.flushPending();
    expect((await h.store.getOwn()).pendingUpload).toBe(false);
    expect(h.sentDirect.map((s) => s.peerUserId)).toContain(h.acceptedContact);
    expect((await h.store.listShares("user")).find((s) => s.targetId === h.acceptedContact)?.state).toBe("sent");
  });

  it("generates random downloadToken, sends only SHA-256 hash on upload, rotates on narrow/block, and routes same-server anonymously", async () => {
    const h = createHarness();
    const seenUploads: { blobId: string; hash: string }[] = [];
    const seenAnonDownloads: { blobId: string; token: string }[] = [];
    const seenFedDownloads: { domain: string; blobId: string; token: string }[] = [];
    const deps = (h.svc as unknown as {
      deps: {
        api: {
          upload: (id: string, b: Uint8Array, prev: string | null | undefined, hash: string) => Promise<{ blobId: string; sizeBytes: number; updatedAt: string }>;
          downloadAnonymous: (id: string, tok: string) => Promise<Uint8Array>;
          downloadFederated: (d: string, id: string, tok: string) => Promise<Uint8Array>;
        };
      };
    }).deps;
    const origUp = deps.api.upload;
    const origAnon = deps.api.downloadAnonymous;
    const origFed = deps.api.downloadFederated;
    deps.api.upload = async (id, b, prev, hash) => {
      seenUploads.push({ blobId: id, hash });
      return origUp(id, b, prev, hash);
    };
    deps.api.downloadAnonymous = async (id, tok) => {
      seenAnonDownloads.push({ blobId: id, token: tok });
      return origAnon(id, tok);
    };
    deps.api.downloadFederated = async (d, id, tok) => {
      seenFedDownloads.push({ domain: d, blobId: id, token: tok });
      return origFed(d, id, tok);
    };

    const img = makeMinimalJpeg(128, 128, false);
    const prev = makeMinimalJpeg(32, 32, false);
    const first = await h.svc.setPreparedPhoto(img, prev);
    expect(first.downloadToken).toBeTruthy();
    expect(seenUploads).toHaveLength(1);
    // Upload header carries SHA-256 hash, NEVER the plaintext token.
    expect(seenUploads[0]!.hash).not.toBe(first.downloadToken);

    // Narrowing visibility rotates both blobId and downloadToken.
    const rotated = await h.svc.setVisibility("chats");
    expect(rotated.blobId).not.toBe(first.blobId);
    expect(rotated.downloadToken).toBeTruthy();
    expect(rotated.downloadToken).not.toBe(first.downloadToken);
    expect(seenUploads).toHaveLength(2);
    expect(seenUploads[1]!.hash).not.toBe(seenUploads[0]!.hash);

    // Same-server peer uses downloadAnonymous with the shared token.
    const peerLocal = crypto.randomUUID();
    await h.store.upsertPeer({
      userId: peerLocal,
      rev: 1,
      senderDeviceId: crypto.randomUUID(),
      versionId: rotated.versionId!,
      profileKey: rotated.profileKey!,
      blobId: rotated.blobId!,
      blobSha256: rotated.blobSha256!,
      blobSize: rotated.blobSize!,
      serverDomain: null,
      downloadToken: rotated.downloadToken!,
      cipherPath: null,
      preview: null,
      displayName: null,
      state: "pending",
      updatedAt: Date.now(),
    });
    const localBytes = await h.svc.fetchPeerPhoto(peerLocal);
    expect(localBytes).not.toBeNull();
    expect(seenAnonDownloads).toEqual([{ blobId: rotated.blobId!, token: rotated.downloadToken! }]);
    expect(seenFedDownloads).toHaveLength(0);

    // Federated peer (serverDomain set) still uses downloadFederated.
    const peerFed = crypto.randomUUID();
    await h.store.upsertPeer({
      userId: peerFed,
      rev: 1,
      senderDeviceId: crypto.randomUUID(),
      versionId: rotated.versionId!,
      profileKey: rotated.profileKey!,
      blobId: rotated.blobId!,
      blobSha256: rotated.blobSha256!,
      blobSize: rotated.blobSize!,
      serverDomain: "peer.example",
      downloadToken: "fed-signed-tok",
      cipherPath: null,
      preview: null,
      displayName: null,
      state: "pending",
      updatedAt: Date.now(),
    });
    await h.svc.fetchPeerPhoto(peerFed);
    expect(seenFedDownloads).toEqual([{ domain: "peer.example", blobId: rotated.blobId!, token: "fed-signed-tok" }]);
  });
});
