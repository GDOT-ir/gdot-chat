import { describe, expect, it, vi } from "vitest";

import { bytesToBase64 } from "@/lib/crypto/encoding";
import { encryptProfilePhotoBlob, generateProfileKey } from "@/lib/crypto/profile-photo-crypto";
import { MemoryBlockedSenderStore } from "@/lib/db/blocked-sender-store";
import {
  MemoryEnvelopeAttemptStore,
  MemorySessionResetCooldownStore,
} from "@/lib/db/envelope-attempt-store";
import { MemoryEnvelopeQuarantineStore } from "@/lib/db/envelope-quarantine-store";
import { MemoryProfilePhotoStore } from "@/lib/db/profile-photo-store";
import { MemoryProfilePhotoFileStore } from "@/lib/profile/profile-photo-file-store";
import { ProfilePhotoService } from "@/lib/profile/profile-photo-service";
import { PROFILE_CONTROL_TYPE, serializeProfileControl } from "@/lib/protocol/profile-payload";
import {
  MemoryConversationStore,
  MemoryMessageStore,
  MemoryReactionStore,
} from "@/lib/test/memory-stores";

import { InboundEnvelopeProcessor } from "./inbound-envelope-processor";

function makeMinimalJpeg(): Uint8Array {
  return new Uint8Array([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x20, 0x00, 0x20, 0x01, 0x01, 0x11, 0x00,
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x00,
    0xff, 0xd9,
  ]);
}

function makeDirectEnvelope(senderUserId: string, senderDeviceId: string, plaintext: string) {
  return {
    id: `env-${crypto.randomUUID()}`,
    senderUserId,
    senderDeviceId,
    messageType: 3 as const,
    ciphertextBase64: bytesToBase64(new TextEncoder().encode(plaintext)),
    createdAt: new Date().toISOString(),
  };
}

function makeRoutingFixture(opts?: { groupPeerIds?: string[] }) {
  let now = 50_000;
  const clock = () => {
    now += 100;
    return now;
  };
  const selfUserId = crypto.randomUUID();
  const selfDeviceId = crypto.randomUUID();
  const groupPeerSet = new Set(opts?.groupPeerIds ?? []);

  const messageStore = new MemoryMessageStore();
  const conversationStore = new MemoryConversationStore();
  const quarantineStore = new MemoryEnvelopeQuarantineStore();
  const blockedSenderStore = new MemoryBlockedSenderStore();
  const attemptStore = new MemoryEnvelopeAttemptStore();
  const profilePhotoStore = new MemoryProfilePhotoStore();
  const profilePhotoFiles = new MemoryProfilePhotoFileStore();
  const acked: string[] = [];

  const profilePhotoService = new ProfilePhotoService({
    store: profilePhotoStore,
    profileStore: {
      get: async () => ({ displayName: "Me", bio: "", phoneE164: "", birthday: "" }),
      save: async () => undefined,
    },
    api: {
      upload: async (blobId, bytes) => ({ blobId, sizeBytes: bytes.length, updatedAt: new Date().toISOString() }),
      deleteOwn: async () => undefined,
      downloadAnonymous: async () => new Uint8Array(0),
      downloadFederated: async () => new Uint8Array(0),
    },
    files: profilePhotoFiles,
    blockedSenderStore,
    audience: {
      listAcceptedPeerUserIds: async () => [],
      listActiveGroups: async () =>
        groupPeerSet.size > 0
          ? [{ groupId: crypto.randomUUID(), memberUserIds: [selfUserId, ...groupPeerSet] }]
          : [],
      listPendingMessageRequestUserIds: async () => [],
      listActiveOwnDeviceIds: async () => [selfDeviceId],
      getLocalIdentity: async () => ({ userId: selfUserId, deviceId: selfDeviceId }),
    },
    transport: {
      sendDirectControl: async () => undefined,
      sendGroupControl: async () => undefined,
      sendOwnDeviceControl: async () => undefined,
    },
    clock,
  });

  const ingestProfileControl = vi.fn(
    (plaintext: string, ctx: { senderUserId?: string; senderDeviceId: string; channel: "direct" | "group"; groupId?: string }) =>
      profilePhotoService.handleIncomingControl(plaintext, ctx),
  );

  const decryptSpy = vi.fn(async (_uid: string, _did: string, _type: 2 | 3, ct: Uint8Array) =>
    new TextDecoder().decode(ct),
  );

  const processor = new InboundEnvelopeProcessor({
    messagesApi: {
      ack: async (id: string) => {
        acked.push(id);
      },
    } as never,
    signalService: {
      decryptIncoming: decryptSpy,
      getIdentityTrust: async () => ({ keyChanged: false, verified: false, hasRemote: true }),
    } as never,
    messageStore,
    conversationStore,
    reactionStore: new MemoryReactionStore(),
    quarantineStore,
    blockedSenderStore,
    attemptStore,
    sessionResetApi: { request: async () => undefined } as never,
    sessionResetCooldown: new MemorySessionResetCooldownStore(),
    mediaTransfer: null,
    sendEncrypted: vi.fn(async () => undefined),
    isDbReady: () => true,
    clock,
    localUserId: async () => selfUserId,
    localDeviceId: async () => selfDeviceId,
    groupStore: {
      listActiveGroupIdsForMember: async (uid: string) =>
        uid === selfUserId || groupPeerSet.has(uid) ? ["grp-1"] : [],
    } as never,
    ingestSenderKeyDistribution: async () => false,
    ingestProfileControl,
    hasCachedPeerProfile: async (uid: string) => (await profilePhotoStore.getPeer(uid)) !== null,
    ingestStrangerProfileRevocation: (plaintext: string, ctx: { senderUserId?: string; senderDeviceId: string }) =>
      profilePhotoService.handleStrangerRevocation(plaintext, ctx),
  });

  return {
    processor,
    conversationStore,
    quarantineStore,
    profilePhotoStore,
    profilePhotoFiles,
    profilePhotoService,
    ingestProfileControl,
    decryptSpy,
    acked,
  };
}

async function seedCachedPeerProfile(
  f: ReturnType<typeof makeRoutingFixture>,
  peerUserId: string,
  peerDeviceId: string,
  rev = 2,
) {
  const key = generateProfileKey();
  const blobId = crypto.randomUUID();
  const plain = makeMinimalJpeg();
  const { blob, sha256 } = encryptProfilePhotoBlob({ profileKey: key, blobId, imageBytes: plain });
  const cipherPath = await f.profilePhotoFiles.writeCiphertext(blobId, blob);
  await f.profilePhotoStore.upsertPeer({
    userId: peerUserId,
    profileKey: key,
    versionId: crypto.randomUUID(),
    blobId,
    rev,
    senderDeviceId: peerDeviceId,
    serverDomain: null,
    downloadToken: null,
    blobSha256: sha256,
    blobSize: blob.length,
    cipherPath,
    preview: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
    displayName: "Ex-Group Peer",
    state: "ready",
    updatedAt: 1000,
  });
  // Warm RAM cache via resolvePeerProfile
  const before = await f.profilePhotoService.resolvePeerProfile(peerUserId);
  expect(before.fullPhotoBytes).not.toBeNull();
  return { blobId, cipherPath };
}

describe("Profile photo inbound routing (NEW-1 & NEW-4 Option B)", () => {
  it("NEW-1: processGroupPeerDirectEnvelope dispatches pairwise gdot.profile.v1, acks it, and creates no conversation or message request", async () => {
    const peerUserId = crypto.randomUUID();
    const peerDeviceId = crypto.randomUUID();
    const f = makeRoutingFixture({ groupPeerIds: [peerUserId] });

    const key = generateProfileKey();
    const wire = serializeProfileControl({
      type: PROFILE_CONTROL_TYPE,
      rev: 1,
      dev: peerDeviceId,
      versionId: crypto.randomUUID(),
      key: bytesToBase64(key),
      photo: null,
      name: null,
    });
    const env = makeDirectEnvelope(peerUserId, peerDeviceId, wire);

    await f.processor.processEnvelope(env);

    expect(f.ingestProfileControl).toHaveBeenCalledTimes(1);
    expect(f.ingestProfileControl).toHaveBeenCalledWith(wire, {
      senderUserId: peerUserId,
      senderDeviceId: peerDeviceId,
      channel: "direct",
    });
    expect(f.acked).toContain(env.id);
    expect(await f.conversationStore.listAll()).toHaveLength(0);
    expect(await f.processor.listMessageRequests()).toHaveLength(0);
  });

  it("NEW-4 Option B: stranger key:null revocation deletes cached photo file, DB row, and RAM cache without creating a message request", async () => {
    const strangerId = crypto.randomUUID();
    const strangerDev = crypto.randomUUID();
    const f = makeRoutingFixture();
    const { cipherPath } = await seedCachedPeerProfile(f, strangerId, strangerDev, 2);

    const revWire = serializeProfileControl({
      type: PROFILE_CONTROL_TYPE,
      rev: 3,
      dev: strangerDev,
      key: null,
    });
    const env = makeDirectEnvelope(strangerId, strangerDev, revWire);

    await f.processor.processEnvelope(env);

    expect(f.acked).toContain(env.id);
    expect(await f.profilePhotoStore.getPeer(strangerId)).toBeNull();
    expect(await f.profilePhotoFiles.readCiphertext(cipherPath)).toBeNull();
    const resolved = await f.profilePhotoService.resolvePeerProfile(strangerId);
    expect(resolved.fullPhotoBytes).toBeNull();
    expect(resolved.previewBytes).toBeNull();
    expect(resolved.displayName).toBeNull();
    expect(await f.conversationStore.listAll()).toHaveLength(0);
    expect(await f.processor.listMessageRequests()).toHaveLength(0);
  });

  it("NEW-4 Option B: non-revocation gdot.profile.v1 from a stranger still goes to quarantine (message request)", async () => {
    const strangerId = crypto.randomUUID();
    const strangerDev = crypto.randomUUID();
    const f = makeRoutingFixture();
    await seedCachedPeerProfile(f, strangerId, strangerDev, 2);

    const key = generateProfileKey();
    const nonRevWire = serializeProfileControl({
      type: PROFILE_CONTROL_TYPE,
      rev: 3,
      dev: strangerDev,
      versionId: crypto.randomUUID(),
      key: bytesToBase64(key),
      photo: null,
      name: null,
    });
    const env = makeDirectEnvelope(strangerId, strangerDev, nonRevWire);

    await f.processor.processEnvelope(env);

    expect(f.acked).toContain(env.id);
    expect(await f.processor.listMessageRequests()).toHaveLength(1);
    expect((await f.profilePhotoStore.getPeer(strangerId))?.rev).toBe(2);
  });

  it("NEW-4 Option B: malformed or stale revocation from a stranger is ignored safely without deleting cache", async () => {
    const strangerId = crypto.randomUUID();
    const strangerDev = crypto.randomUUID();
    const f = makeRoutingFixture();
    const { cipherPath } = await seedCachedPeerProfile(f, strangerId, strangerDev, 5);

    // 1. Stale rev (rev 3 < existing rev 5) -> silently ignored, cache untouched, no request
    const staleWire = serializeProfileControl({
      type: PROFILE_CONTROL_TYPE,
      rev: 3,
      dev: strangerDev,
      key: null,
    });
    const staleEnv = makeDirectEnvelope(strangerId, strangerDev, staleWire);
    await f.processor.processEnvelope(staleEnv);

    expect(f.acked).toContain(staleEnv.id);
    expect((await f.profilePhotoStore.getPeer(strangerId))?.rev).toBe(5);
    expect(await f.profilePhotoFiles.readCiphertext(cipherPath)).not.toBeNull();
    expect(await f.processor.listMessageRequests()).toHaveLength(0);

    // 2. Malformed revocation (negative rev, bad dev, oversized) -> does not crash or delete cache
    const badPayloads = [
      JSON.stringify({ type: PROFILE_CONTROL_TYPE, rev: -1, dev: strangerDev, key: null }),
      JSON.stringify({ type: PROFILE_CONTROL_TYPE, rev: 99, dev: "not-a-uuid", key: null }),
      JSON.stringify({ type: PROFILE_CONTROL_TYPE, rev: 99, dev: strangerDev, key: null, pad: "x".repeat(20_000) }),
    ];
    for (const bad of badPayloads) {
      const badEnv = makeDirectEnvelope(strangerId, strangerDev, bad);
      await expect(f.processor.processEnvelope(badEnv)).resolves.toBeUndefined();
      expect((await f.profilePhotoStore.getPeer(strangerId))?.rev).toBe(5);
      expect(await f.profilePhotoFiles.readCiphertext(cipherPath)).not.toBeNull();
    }
  });
});
