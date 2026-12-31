
import { MemoryBlockedSenderStore } from "@/lib/db/blocked-sender-store";
import { MemoryEnvelopeAttemptStore } from "@/lib/db/envelope-attempt-store";
import { MemoryEnvelopeQuarantineStore } from "@/lib/db/envelope-quarantine-store";
import { MemoryConversationStore, MemoryMessageStore, MemoryReactionStore } from "@/lib/test/memory-stores";

import { wireIdentityAndGroups } from "@/lib/services/wiring/crypto-identity";
import { wireSyncAndLinking } from "@/lib/services/wiring/messaging-sync";

jest.mock("@/lib/db/database", () => ({
  sqlCipherDatabase: {
    isOpen: () => true,
    getFirst: jest.fn(async () => null),
    getAll: jest.fn(async () => []),
    run: jest.fn(async () => ({ changes: 0 })),
    exec: jest.fn(async () => undefined),
  },
}));
jest.mock("@/lib/identity/app-hardware-keys", () => ({
  appHardwareKeys: {
    mode: () => "hardware",
    isSoftwareFallback: () => false,
    sign: jest.fn(async () => new Uint8Array(64)),
    publicKey: jest.fn(async () => new Uint8Array(32)),
  },
}));
jest.mock("gdot-background-sync", () => ({
  __esModule: true,
  default: {
    configureExpiryReaper: jest.fn(async () => undefined),
    cancelAllNotifications: jest.fn(async () => false),
    showLocalNotification: jest.fn(async () => undefined),
  },
}));
jest.mock("@/lib/notifications/local-notification", () => ({
  postRoutedLocalNotification: jest.fn(async () => undefined),
}));
jest.mock("@/lib/notifications/message-notifications", () => ({
  NOTIFICATIONS_TOGGLE_ID: "notifications",
  checkOptionalNotificationPermission: jest.fn(async () => false),
  MessageNotificationCoordinator: class {
    notifyIncomingMessage = jest.fn(async () => undefined);
    clearForConversation = jest.fn(async () => undefined);
  },
}));
jest.mock("@/lib/identity/group-catchup-marker", () => ({
  groupCatchUpMarker: () => ({
    isCaughtUp: jest.fn(async () => true),
    markCaughtUp: jest.fn(async () => undefined),
  }),
}));
jest.mock("@/lib/identity/send-block", () => ({
  softwareFallbackGuard: () => async () => null,
}));
jest.mock("@/stores/settings-store", () => ({
  READ_RECEIPTS_TOGGLE_ID: "read-receipts",
  useSettingsStore: {
    getState: () => ({
      getToggle: () => false,
    }),
  },
}));
jest.mock("@/lib/session/app-lock-store", () => ({
  appLockStore: {
    isUnlocked: true,
    onLock: jest.fn(() => () => undefined),
    onUnlock: jest.fn(() => () => undefined),
  },
}));
jest.mock("@/lib/session/auth-store", () => ({
  isOfflineToken: () => false,
  authStore: {
    isUnlocked: () => true,
    getUserId: jest.fn(async () => "me"),
    getAccessToken: jest.fn(async () => "tok"),
    clearSessionExpired: jest.fn(async () => undefined),
    onTokensUpdated: jest.fn(() => () => undefined),
  },
}));
jest.mock("@/lib/servers/active-profile", () => {
  const actual = jest.requireActual("@/lib/servers/active-profile");
  return {
    ...actual,
    activeProfile: () => ({ serverId: "srv", ktWitnesses: [], ktWitnessQuorum: 0 }),
    activeProfileId: () => "default",
  };
});


function randomUuid() {
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function makeMemoryGroupStore(initialMembers: { groupId: string; userId: string; username: string; leftAt: number | null; authState?: string }[]) {
  const members = initialMembers.map((m) => ({
    ...m,
    role: "member" as const,
    joinedAt: 1000,
    reviewState: "reviewed" as const,
    mikMismatch: false,
    usernameSource: "self_e2ee" as const,
    serverDomain: null as string | null,
  }));
  const groups = new Map<string, Record<string, unknown>>();
  return {
    getGroup: jest.fn(async (gid: string) => groups.get(gid) ?? { id: gid, name: "G", inviteState: "accepted", epoch: 1 }),
    upsertGroup: jest.fn(async (g: Record<string, unknown>) => {
      groups.set(String(g.id), g);
    }),
    listMembers: jest.fn(async (gid: string, activeOnly: boolean) =>
      members.filter((m) => m.groupId === gid && (!activeOnly || m.leftAt === null)),
    ),
    upsertMember: jest.fn(async (row: (typeof members)[number]) => {
      const idx = members.findIndex((m) => m.groupId === row.groupId && m.userId === row.userId);
      if (idx >= 0) members[idx] = { ...members[idx]!, ...row };
      else members.push(row);
    }),
    markMemberLeft: jest.fn(async (gid: string, uid: string, leftAt: number) => {
      const found = members.find((m) => m.groupId === gid && m.userId === uid);
      if (found) found.leftAt = leftAt;
    }),
    listActiveGroupIdsForMember: jest.fn(async () => []),
  };
}

describe("Profile photo top-level wiring (#1)", () => {
  it("wireSyncAndLinking wires block, unblock, acceptMessageRequest, and syncConnected to ProfilePhotoService", async () => {
    let connCb: ((connected: boolean) => void) | null = null;
    const signalr = {
      setConnectionHandler: jest.fn((cb: (connected: boolean) => void) => {
        connCb = cb;
      }),
      setPreKeysLowHandler: jest.fn(),
      setEnvelopeHandler: jest.fn(),
      setSessionResetHandler: jest.fn(),
      setGroupMembershipChangedHandler: jest.fn(),
      setIdentityEventHandler: jest.fn(),
      connect: jest.fn(async () => undefined),
      disconnect: jest.fn(async () => undefined),
      isConnected: () => false,
    };

    const blockedSenderStore = new MemoryBlockedSenderStore();
    const envelopeQuarantineStore = new MemoryEnvelopeQuarantineStore();
    const envelopeAttemptStore = new MemoryEnvelopeAttemptStore();
    const conversationStore = new MemoryConversationStore();
    const messageStore = new MemoryMessageStore();
    const reactionStore = new MemoryReactionStore();

    const profilePhotoSvc = {
      handleIncomingControl: jest.fn(async () => false),
      handleOwnDeviceControl: jest.fn(async () => false),
      onContactBlocked: jest.fn(async () => undefined),
      onContactUnblocked: jest.fn(async () => undefined),
      onPeerBecameEligible: jest.fn(async () => undefined),
      fetchPeerPhoto: jest.fn(async () => null),
      flushPending: jest.fn(async () => undefined),
    };

    const { syncService } = wireSyncAndLinking({
      core: {
        signalr,
        identityStore: { getLocalIdentity: jest.fn(async () => ({ userId: "me", deviceId: "my-dev" })) },
        ownIdentityStore: { get: jest.fn(async () => null) },
        deviceListStore: {},
        accountsApi: {},
        linkSessionsApi: {},
        devicesApi: { listMyDevices: jest.fn(async () => []) },
        messagesApi: {
          ack: jest.fn(async () => undefined),
          pull: jest.fn(async () => []),
          getPending: jest.fn(async () => []),
          send: jest.fn(async () => undefined),
        },
        sessionResetApi: { request: jest.fn(async () => undefined) },
        usersApi: { getProfile: jest.fn(async (uid: string) => ({ userId: uid, username: "peer" })) },
        sessionStore: {},
      } as never,
      stores: {
        groupStore: makeMemoryGroupStore([]),
        groupReceiptStore: {},
        envelopeQuarantineStore,
        blockedSenderStore,
        envelopeAttemptStore,
        messageChangeBus: { emit: jest.fn(), subscribe: jest.fn(() => () => undefined) },
        messageStore,
        outboxStore: { listPending: jest.fn(async () => []) },
        pendingReceiptStore: { listPending: jest.fn(async () => []), listDue: jest.fn(async () => []) },
        pendingOutgoingSendStore: { listPending: jest.fn(async () => []), listDue: jest.fn(async () => []) },
      } as never,
      postVault: {
        reactionStore,
        conversationStore,
        attachmentsApi: {},
      } as never,
      identity: {
        peerDirectory: { invalidate: jest.fn(), sendableDevices: jest.fn(async () => []) },
        groupSenderKeyService: {
          setOnDeliveryKeyAvailable: jest.fn(),
          setLocalIdentity: jest.fn(),
          handleInboundControl: jest.fn(async () => false),
        },
        groupSyncService: {
          syncAll: jest.fn(async () => []),
          setInvitePolicyDeps: jest.fn(),
          listSyncMarkers: { noteConnection: jest.fn() },
        },
        contactTrust: {
          handleControl: jest.fn(async () => false),
          requestSync: jest.fn(async () => undefined),
        },
        ownDeviceControl: {
          handle: jest.fn(async () => false),
          requestUskIfMissing: jest.fn(async () => undefined),
        },
        messageNotificationCoordinator: {
          notifyIncomingMessage: jest.fn(async () => undefined),
          clearForConversation: jest.fn(async () => undefined),
        },
      } as never,
      signalService: {
        decryptIncoming: jest.fn(async () => "hi"),
        getIdentityTrust: jest.fn(async () => ({ keyChanged: false, verified: false, hasRemote: true })),
        replenishLocalPreKeysIfNeeded: jest.fn(async () => undefined),
      } as never,
      mediaBlobCache: {} as never,
      getHistoryTransfer: () => ({ handleControl: jest.fn(async () => false) }) as never,
      getProfilePhotoService: () => profilePhotoSvc as never,
    });

    const peerId = randomUuid();
    const peerDev = randomUuid();

    // 1. Block -> profilePhotoSvc.onContactBlocked(peerId)
    await syncService.blockSender({ senderUserId: peerId, senderDeviceId: peerDev, senderUsername: "peer" });
    expect(profilePhotoSvc.onContactBlocked).toHaveBeenCalledWith(peerId);

    // 2. Unblock -> profilePhotoSvc.onContactUnblocked(peerId)
    await syncService.unblockSender(`user:${peerId.toLowerCase()}`);
    expect(profilePhotoSvc.onContactUnblocked).toHaveBeenCalledWith(peerId.toLowerCase());

    // 3. Accept message request -> onPeerBecameEligible + fetchPeerPhoto
    const reqPeer = randomUuid();
    await envelopeQuarantineStore.upsertPending({
      serverEnvelopeId: `env-${randomUuid()}`,
      senderDeviceId: randomUuid(),
      senderUserId: reqPeer,
      senderUsername: "requester",
      kind: "message_request",
      messageType: 99,
      ciphertext: new TextEncoder().encode("hello"),
      errorClass: "message_request",
      errorName: "unknown_sender",
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });
    const pending = await envelopeQuarantineStore.listPendingMessageRequests();
    await syncService.acceptMessageRequestsFromSender([pending[0]!.id]);
    expect(profilePhotoSvc.onPeerBecameEligible).toHaveBeenCalledWith(reqPeer);
    expect(profilePhotoSvc.fetchPeerPhoto).toHaveBeenCalledWith(reqPeer);

    // 4. Sync connected -> flushPending
    await syncService.start();
    expect(connCb).not.toBeNull();
    connCb!(true);
    await new Promise((r) => setTimeout(r, 10));
    expect(profilePhotoSvc.flushPending).toHaveBeenCalledTimes(1);
    await syncService.stop();
  });

  it("wireIdentityAndGroups wires group member removal and self-leave to onAccessPossiblyLost", async () => {
    const me = randomUuid();
    const peerA = randomUuid();
    const peerB = randomUuid();
    const groupId = randomUuid();

    const groupStore = makeMemoryGroupStore([
      { groupId, userId: me, username: "me", leftAt: null },
      { groupId, userId: peerA, username: "alice", leftAt: null },
      { groupId, userId: peerB, username: "bob", leftAt: null },
    ]);

    const onAccessPossiblyLost = jest.fn(async () => undefined);
    let serverMembers: { userId: string; username: string; role: string; joinedAt: string }[] | "denied" = [
      { userId: me, username: "me", role: "member", joinedAt: new Date().toISOString() },
      { userId: peerB, username: "bob", role: "member", joinedAt: new Date().toISOString() },
    ];

    const identity = wireIdentityAndGroups({
      core: {
        apiClient: {},
        identityStore: {},
        ownIdentityStore: { get: jest.fn(async () => null) },
        deviceListStore: {},
        accountsApi: {},
        crypto: { provider: {}, stores: {} },
        messagesApi: {},
        usersApi: { getProfile: jest.fn(async () => ({ username: "u" })) },
        groupsApi: {
          listMembers: jest.fn(async () => {
            if (serverMembers === "denied") {
              const err = new Error("Forbidden") as Error & { status?: number };
              err.status = 403;
              throw err;
            }
            return serverMembers;
          }),
          getGroup: jest.fn(async () => ({ id: groupId, name: "G", epoch: 2 })),
          listMembershipEvents: jest.fn(async () => []),
          create: jest.fn(async () => ({})),
          addMembers: jest.fn(async () => ({})),
          removeMember: jest.fn(async () => ({})),
          leave: jest.fn(async () => ({})),
        },
      } as never,
      signalService: { setDeviceGate: jest.fn() } as never,
      groupStore: groupStore as never,
      senderKeyStore: {
        deleteOwn: jest.fn(async () => undefined),
        getOwn: jest.fn(async () => null),
        saveOwn: jest.fn(async () => undefined),
        listAllOwn: jest.fn(async () => []),
      } as never,
      messageStore: {} as never,
      getDeviceLinkService: () => ({ refresh: jest.fn(async () => undefined) }) as never,
      getProfilePhotoService: () => ({ onAccessPossiblyLost }),
    });

    identity.groupSenderKeyService.setLocalIdentity(me, randomUuid());
    jest.spyOn(identity.groupSenderKeyService, "rotateOwnSenderKey").mockResolvedValue(undefined as never);

    // 1. Member peerA removed from group -> onAccessPossiblyLost(peerA)
    await identity.groupSyncService.syncGroup(groupId);
    await new Promise((r) => setTimeout(r, 10));
    expect(onAccessPossiblyLost).toHaveBeenCalledWith(peerA);

    // 2. Self leaves / removed (403 denied) -> onAccessPossiblyLost called for remaining member peerB
    onAccessPossiblyLost.mockClear();
    serverMembers = "denied";
    await identity.groupSyncService.syncGroup(groupId);
    await new Promise((r) => setTimeout(r, 10));
    expect(onAccessPossiblyLost).toHaveBeenCalledWith(peerB);

    // app-services.ts → wireIdentityAndGroups is covered behaviorally in profile-photo-app-services-wiring.test.tsx.
  });

  it("R3-2: rejecting or expiring a message request rotates the profile key via real wireSyncAndLinking (visibility chats_groups_requests)", async () => {
    const { MemoryProfilePhotoStore } = jest.requireActual("@/lib/db/profile-photo-store") as typeof import("@/lib/db/profile-photo-store");
    const { MemoryProfilePhotoFileStore } = jest.requireActual("@/lib/profile/profile-photo-file-store") as typeof import("@/lib/profile/profile-photo-file-store");
    const { ProfilePhotoService } = jest.requireActual("@/lib/profile/profile-photo-service") as typeof import("@/lib/profile/profile-photo-service");

    for (const mode of ["reject", "expire"] as const) {
      const selfUserId = randomUuid();
      const selfDeviceId = randomUuid();
      const requester = randomUuid();
      const store = new MemoryProfilePhotoStore();
      const files = new MemoryProfilePhotoFileStore();
      const quarantine = new MemoryEnvelopeQuarantineStore();
      let pendingRequesters = [requester];
      const sentDirect: { peerUserId: string; plaintext: string }[] = [];
      const svc = new ProfilePhotoService({
        store,
        profileStore: { get: async () => ({ displayName: "Me", bio: "", phoneE164: "", birthday: "" }), save: async () => undefined },
        api: {
          upload: async (blobId: string, bytes: Uint8Array) => ({ blobId, sizeBytes: bytes.length, updatedAt: new Date().toISOString() }),
          deleteOwn: async () => undefined,
          downloadAnonymous: async () => new Uint8Array(0),
          downloadFederated: async () => new Uint8Array(0),
        },
        files,
        blockedSenderStore: new MemoryBlockedSenderStore(),
        audience: {
          listAcceptedPeerUserIds: async () => [],
          listActiveGroups: async () => [],
          listPendingMessageRequestUserIds: async () => pendingRequesters,
          listActiveOwnDeviceIds: async () => [selfDeviceId],
          getLocalIdentity: async () => ({ userId: selfUserId, deviceId: selfDeviceId }),
        },
        transport: {
          sendDirectControl: async (peerUserId: string, plaintext: string) => {
            sentDirect.push({ peerUserId, plaintext });
          },
          sendGroupControl: async () => undefined,
          sendOwnDeviceControl: async () => undefined,
        },
      } as never);
      await svc.setShareName(true);
      await svc.setVisibility("chats_groups_requests");
      // The requester was shared our profile key while their request was pending.
      await store.upsertShare({ targetKind: "user", targetId: requester, rev: (await store.getOwn()).rev, state: "sent", updatedAt: Date.now() });
      const before = await store.getOwn();

      const { syncService } = wireSyncAndLinking({
        core: {
          signalr: { setConnectionHandler: jest.fn(), setPreKeysLowHandler: jest.fn(), setEnvelopeHandler: jest.fn(), setSessionResetHandler: jest.fn(), setGroupMembershipChangedHandler: jest.fn(), setIdentityEventHandler: jest.fn(), connect: jest.fn(async () => undefined), disconnect: jest.fn(async () => undefined), isConnected: () => false },
          identityStore: { getLocalIdentity: jest.fn(async () => ({ userId: selfUserId, deviceId: selfDeviceId })) },
          ownIdentityStore: { get: jest.fn(async () => null) },
          deviceListStore: {}, accountsApi: {}, linkSessionsApi: {},
          devicesApi: { listMyDevices: jest.fn(async () => []) },
          messagesApi: { ack: jest.fn(async () => undefined), getPending: jest.fn(async () => []), send: jest.fn(async () => undefined) },
          sessionResetApi: { request: jest.fn(async () => undefined) },
          usersApi: { getProfile: jest.fn(async (uid: string) => ({ userId: uid, username: "peer" })) },
          sessionStore: {},
        } as never,
        stores: {
          groupStore: makeMemoryGroupStore([]), groupReceiptStore: {},
          envelopeQuarantineStore: quarantine,
          blockedSenderStore: new MemoryBlockedSenderStore(),
          envelopeAttemptStore: new MemoryEnvelopeAttemptStore(),
          messageChangeBus: { emit: jest.fn(), subscribe: jest.fn(() => () => undefined) },
          messageStore: new MemoryMessageStore(),
          outboxStore: { listPending: jest.fn(async () => []) },
          pendingReceiptStore: { listPending: jest.fn(async () => []), listDue: jest.fn(async () => []) },
          pendingOutgoingSendStore: { listPending: jest.fn(async () => []), listDue: jest.fn(async () => []) },
        } as never,
        postVault: { reactionStore: new MemoryReactionStore(), conversationStore: new MemoryConversationStore(), attachmentsApi: {} } as never,
        identity: {
          peerDirectory: { invalidate: jest.fn(), sendableDevices: jest.fn(async () => []) },
          groupSenderKeyService: { setOnDeliveryKeyAvailable: jest.fn(), setLocalIdentity: jest.fn() },
          groupSyncService: { syncAll: jest.fn(async () => []), setInvitePolicyDeps: jest.fn(), listSyncMarkers: { noteConnection: jest.fn() } },
          contactTrust: { handleControl: jest.fn(async () => false) },
          ownDeviceControl: { handle: jest.fn(async () => false) },
          messageNotificationCoordinator: { notifyIncomingMessage: jest.fn(async () => undefined), clearForConversation: jest.fn() },
        } as never,
        signalService: { decryptIncoming: jest.fn(async () => "hi"), getIdentityTrust: jest.fn(async () => ({ keyChanged: false })) } as never,
        mediaBlobCache: {} as never,
        getHistoryTransfer: () => ({ handleControl: jest.fn(async () => false) }) as never,
        getProfilePhotoService: () => svc as never,
      });

      await quarantine.upsertPending({
        serverEnvelopeId: `env-${randomUuid()}`,
        senderDeviceId: randomUuid(),
        senderUserId: requester,
        senderUsername: "requester",
        kind: "message_request",
        messageType: 99,
        ciphertext: new TextEncoder().encode("hello"),
        errorClass: "message_request",
        errorName: "unknown_sender",
        createdAt: Date.now() - 1000,
        expiresAt: mode === "expire" ? Date.now() - 10 : Date.now() + 60_000,
      });
      const rows = await quarantine.listPendingMessageRequests();
      expect(rows).toHaveLength(1);

      pendingRequesters = [];
      if (mode === "reject") {
        await syncService.rejectMessageRequestsFromSender([rows[0]!.id]);
      } else {
        // Real pull path calls inbound.expireStaleMessageRequests(); invoke the same processor method.
        await (syncService as unknown as { inbound: { expireStaleMessageRequests(): Promise<void> } }).inbound.expireStaleMessageRequests();
      }
      await new Promise((r) => setTimeout(r, 10));
      const after = await store.getOwn();
      expect(after.rev).toBeGreaterThan(before.rev);
      expect(after.profileKey).not.toEqual(before.profileKey);
    }
  });
});
