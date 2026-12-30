import { AttachmentsApi } from "@/lib/api/attachments-api";
import {
  MessageChangeBus,
  withAttachmentChangeNotifications,
  withMessageChangeNotifications,
} from "@/lib/chat/message-change-bus";
import { PreKeyManager } from "@/lib/crypto/pre-key-manager";
import { SignalService } from "@/lib/crypto/signal-service";
import { AttachmentStore } from "@/lib/db/attachment-store";
import { SqlBlockedSenderStore } from "@/lib/db/blocked-sender-store";
import { ConversationStore } from "@/lib/db/conversation-store";
// eslint-disable-next-line import/no-unresolved -- platform file (database.native.ts / database.web.ts), resolved by Metro
import { sqlCipherDatabase } from "@/lib/db/database";
import { EnvelopeAttemptStore } from "@/lib/db/envelope-attempt-store";
import { EnvelopeQuarantineStore } from "@/lib/db/envelope-quarantine-store";
import { GroupReceiptStore } from "@/lib/db/group-receipt-store";
import { GroupStore } from "@/lib/db/group-store";
import { MessageStore } from "@/lib/db/message-store";
import { OutboxStore } from "@/lib/db/outbox-store";
import { SqlOwnSyncStore } from "@/lib/db/own-sync-store";
import { PendingOutgoingSendStore } from "@/lib/db/pending-outgoing-send-store";
import { PendingReceiptStore } from "@/lib/db/pending-receipt-store";
import { ReactionStore } from "@/lib/db/reaction-store";
import { SenderKeyStore } from "@/lib/db/sender-key-store";
import { appHardwareKeys } from "@/lib/identity/app-hardware-keys";
import { DeviceLinkService, isOwnDevicePending } from "@/lib/identity/device-link-service";
import { groupCatchUpMarker } from "@/lib/identity/group-catchup-marker";
import { HardwareWrappedSenderKeyStore } from "@/lib/identity/record-protection";
import { softwareFallbackGuard } from "@/lib/identity/send-block";
import { afterLocalUskRotation } from "@/lib/identity/usk-rotation";
import type { HistoryTransferService } from "@/lib/history/history-transfer-service";
import type { SealedSenderService } from "@/lib/session/sealed-sender-service";
import type { MediaBlobCacheStore } from "@/lib/media/media-blob-cache";
import { appLockStore } from "@/lib/session/app-lock-store";
import { authStore } from "@/lib/session/auth-store";
import type { ExpiryReaperManifest } from "@/lib/session/disappearing/expiry-reaper-manifest";
import { SyncService } from "@/lib/session/sync-service";
import { READ_RECEIPTS_TOGGLE_ID, useSettingsStore } from "@/stores/settings-store";

import type { CoreAndCrypto, IdentityAndGroups } from "./crypto-identity";

export function wireCoreStores(deps: {
  core: CoreAndCrypto;
  expiryReaperManifest: ExpiryReaperManifest;
}) {
  const {
    core: { recordCipher },
    expiryReaperManifest,
  } = deps;

  const groupStore = new GroupStore(sqlCipherDatabase, expiryReaperManifest);
  const groupReceiptStore = new GroupReceiptStore(sqlCipherDatabase);
  const senderKeyStore = new HardwareWrappedSenderKeyStore(new SenderKeyStore(sqlCipherDatabase), recordCipher);
  const envelopeQuarantineStore = new EnvelopeQuarantineStore(sqlCipherDatabase);
  const blockedSenderStore = new SqlBlockedSenderStore(sqlCipherDatabase);
  const envelopeAttemptStore = new EnvelopeAttemptStore(sqlCipherDatabase);
  // Live chat updates: every message / attachment write (sync, sends, media, disappearing) emits a
  // change; open chats reload on it instead of polling (SyncService.onMessagesChanged).
  const messageChangeBus = new MessageChangeBus();
  const messageStore = withMessageChangeNotifications(
    new MessageStore(sqlCipherDatabase, expiryReaperManifest),
    messageChangeBus,
  );
  const outboxStore = new OutboxStore(sqlCipherDatabase);
  const pendingReceiptStore = new PendingReceiptStore(sqlCipherDatabase);
  const pendingOutgoingSendStore = new PendingOutgoingSendStore(sqlCipherDatabase);

  return {
    groupStore,
    groupReceiptStore,
    senderKeyStore,
    envelopeQuarantineStore,
    blockedSenderStore,
    envelopeAttemptStore,
    messageChangeBus,
    messageStore,
    outboxStore,
    pendingReceiptStore,
    pendingOutgoingSendStore,
  };
}

export type CoreStores = ReturnType<typeof wireCoreStores>;

export function wirePostVaultStoresAndSignal(deps: {
  core: CoreAndCrypto;
  expiryReaperManifest: ExpiryReaperManifest;
  messageChangeBus: MessageChangeBus;
}) {
  const {
    core: { apiClient, crypto, cryptoKeyStore, identityStore, ownIdentityStore, deviceListStore, devicesApi, sessionStore },
    expiryReaperManifest,
    messageChangeBus,
  } = deps;

  const reactionStore = new ReactionStore(sqlCipherDatabase);
  const conversationStore = new ConversationStore(sqlCipherDatabase, expiryReaperManifest);
  const attachmentStore = withAttachmentChangeNotifications(
    new AttachmentStore(sqlCipherDatabase),
    messageChangeBus,
  );
  const attachmentsApi = new AttachmentsApi(apiClient);
  const preKeyManager = new PreKeyManager(
    crypto,
    cryptoKeyStore,
    identityStore,
    devicesApi,
    () => appLockStore.isUnlocked,
  );
  const signalService = new SignalService(
    crypto,
    identityStore,
    devicesApi,
    preKeyManager,
    sessionStore,
    { isDevicePending: () => isOwnDevicePending({ ownIdentityStore, deviceListStore }) },
  );

  return {
    reactionStore,
    conversationStore,
    attachmentStore,
    attachmentsApi,
    preKeyManager,
    signalService,
  };
}

export type PostVaultStoresAndSignal = ReturnType<typeof wirePostVaultStoresAndSignal>;

export function wireSyncAndLinking(deps: {
  core: CoreAndCrypto;
  stores: CoreStores;
  postVault: PostVaultStoresAndSignal;
  identity: IdentityAndGroups;
  signalService: SignalService;
  mediaBlobCache: MediaBlobCacheStore;
  getHistoryTransfer: () => HistoryTransferService;
  getSealedSenderService?: () => SealedSenderService | null;
  getProfilePhotoService?: () => {
    handleIncomingControl: (plaintext: string, ctx: { senderUserId?: string; senderDeviceId: string; channel: "direct" | "group"; groupId?: string }) => Promise<boolean>;
    handleOwnDeviceControl: (plaintext: string, ctx: { senderUserId?: string; senderDeviceId: string; channel: "direct" | "group" }) => Promise<boolean>;
    onContactBlocked: (userId: string) => Promise<void>;
    onContactUnblocked: (userId: string) => Promise<void>;
    onPeerBecameEligible: (userId: string) => Promise<void>;
    fetchPeerPhoto: (userId: string) => Promise<Uint8Array | null>;
    onAccessPossiblyLost: (userId: string) => Promise<void>;
    flushPending: () => Promise<void>;
    hasCachedPeerProfile?: (userId: string) => Promise<boolean>;
    handleStrangerRevocation?: (plaintext: string, ctx: { senderUserId?: string; senderDeviceId: string }) => Promise<boolean>;
  } | null;
  getPirStatusService?: () => {
    handleIncomingControl: (plaintext: string, ctx: { senderUserId?: string; senderDeviceId: string; channel: "direct" | "group"; groupId?: string }) => Promise<boolean>;
    handleStrangerRevocation: (plaintext: string, ctx: { senderUserId?: string; senderDeviceId: string }) => Promise<boolean>;
    hasCachedPeerStatus: (userId: string) => Promise<boolean>;
    onContactBlocked: (userId: string) => Promise<void>;
    onContactUnblocked: (userId: string) => Promise<void>;
    onPeerBecameEligible: (userId: string) => Promise<void>;
    onAccessPossiblyLost: (userId: string) => Promise<void>;
    flushPending: () => Promise<void>;
  } | null;
}) {
  const {
    core: {
      signalr,
      identityStore,
      ownIdentityStore,
      deviceListStore,
      accountsApi,
      linkSessionsApi,
      devicesApi,
      messagesApi,
      sessionResetApi,
      usersApi,
      sessionStore,
    },
    stores: {
      groupStore,
      groupReceiptStore,
      envelopeQuarantineStore,
      blockedSenderStore,
      envelopeAttemptStore,
      messageChangeBus,
      messageStore,
      outboxStore,
      pendingReceiptStore,
      pendingOutgoingSendStore,
    },
    postVault: { reactionStore, conversationStore, attachmentsApi },
    identity: {
      peerDirectory,
      contactTrust,
      mediaTransferRef,
      groupSenderKeyService,
      ownDeviceControl,
      groupSyncService,
      messageNotificationCoordinator,
    },
    signalService,
    mediaBlobCache,
    getHistoryTransfer,
    getSealedSenderService,
    getProfilePhotoService,
    getPirStatusService,
  } = deps;

  // FEAT-29 Option 3: wire group invite request policy using 1:1 acceptance (conversationStore.getByPeer).
  groupSyncService.setInvitePolicyDeps({
    isPeerAccepted: async (userId) => Boolean(await conversationStore.getByPeer(userId)),
    groupAddPolicy: () => useSettingsStore.getState().groupAddPolicy,
    autoBlockDisallowedGroupAdder: () => useSettingsStore.getState().autoBlockDisallowedGroupAdder,
    onAutoBlockAdder: async (adderUserId) => {
      await blockedSenderStore.block({ senderUserId: adderUserId, blockedAtMs: Date.now() });
    },
  });

  const syncService = new SyncService(
    messagesApi,
    signalr,
    signalService,
    messageStore,
    conversationStore,
    identityStore,
    authStore,
    reactionStore,
    null,
    {
      quarantineStore: envelopeQuarantineStore,
      blockedSenderStore,
      attemptStore: envelopeAttemptStore,
      sessionResetApi,
      sessionStore,
      outboxStore,
      pendingReceiptStore,
      pendingOutgoingSendStore,
      mediaBlobCache,
      messageChanges: messageChangeBus,
      ownSyncStore: new SqlOwnSyncStore(sqlCipherDatabase),
      deviceDirectory: {
        sendableDevices: (userId) => peerDirectory.sendableDevices(userId),
      },
      attachmentExists: async (attachmentId) => {
        // SEC-104: Route existence checks through MediaTransferService so anonymous/sealed-sender
        // uploads never send an authenticated Bearer JWT probe.
        if (mediaTransferRef.current) {
          return mediaTransferRef.current.attachmentExists(attachmentId);
        }
        if (getSealedSenderService?.()?.isConfigured()) return false;
        try {
          // sealed-fallback-allow: user-chosen-identified
          await attachmentsApi.getStatus(attachmentId);
          return true;
        } catch {
          return false;
        }
      },
      reuploadMediaBlob: async (params) => {
        if (!mediaTransferRef.current) {
          throw new Error("Media transfer not ready");
        }
        return mediaTransferRef.current.reuploadFromCachedCiphertext(params);
      },
      resolveUsername: async (userId) => {
        try {
          const profile = await usersApi.getProfile(userId);
          return profile.username;
        } catch {
          return null;
        }
      },
      groupSenderKeyService,
      groupSyncService,
      groupStore,
      groupReceiptStore,
      // Step 11: a real software fallback (keys in software on a phone with secure hardware) blocks sending.
      sendGuard: softwareFallbackGuard(appHardwareKeys),
      readReceiptsEnabled: () => useSettingsStore.getState().getToggle(READ_RECEIPTS_TOGGLE_ID),
      onIncomingMessage: async (target) => {
        if (target.kind === "group") {
          const grp = await groupStore.getGroup(target.id).catch(() => null);
          if (grp?.inviteState === "pending") return;
        }
        await messageNotificationCoordinator.notifyIncomingMessage(target);
      },
      onConversationRead: (conversationId) => messageNotificationCoordinator.clearForConversation(conversationId),
      ingestOwnDeviceControl: async (plaintext, ctx) =>
        (await ownDeviceControl.handle(plaintext, ctx)) ||
        (await getHistoryTransfer().handleControl(plaintext, ctx)) ||
        (await contactTrust.handleControl(plaintext, ctx)) ||
        (await getProfilePhotoService?.()?.handleOwnDeviceControl(plaintext, ctx) ?? false),
      ingestProfileControl: async (plaintext, ctx) => {
        const photoHandled = (await getProfilePhotoService?.()?.handleIncomingControl(plaintext, ctx)) ?? false;
        const statusHandled = (await getPirStatusService?.()?.handleIncomingControl(plaintext, ctx)) ?? false;
        return photoHandled || statusHandled;
      },
      onSenderBlocked: async (userId) => {
        await getProfilePhotoService?.()?.onContactBlocked(userId);
        await getPirStatusService?.()?.onContactBlocked(userId).catch(() => undefined);
      },
      onSenderUnblocked: async (userId) => {
        await getProfilePhotoService?.()?.onContactUnblocked(userId);
        await getPirStatusService?.()?.onContactUnblocked(userId).catch(() => undefined);
      },
      onMessageRequestAccepted: async (userId) => {
        const svc = getProfilePhotoService?.();
        if (svc) {
          await svc.onPeerBecameEligible(userId);
          await svc.fetchPeerPhoto(userId);
        }
        await getPirStatusService?.()?.onPeerBecameEligible(userId).catch(() => undefined);
      },
      onMessageRequestRejected: async (userId) => {
        await getProfilePhotoService?.()?.onAccessPossiblyLost(userId);
        await getPirStatusService?.()?.onAccessPossiblyLost(userId).catch(() => undefined);
      },
      onSyncConnected: () => {
        void getProfilePhotoService?.()?.flushPending().catch(() => undefined);
        void getPirStatusService?.()?.flushPending().catch(() => undefined);
      },
      hasCachedPeerProfile: async (userId) =>
        ((await getProfilePhotoService?.()?.hasCachedPeerProfile?.(userId)) ?? false) ||
        ((await getPirStatusService?.()?.hasCachedPeerStatus?.(userId)) ?? false),
      ingestStrangerProfileRevocation: async (plaintext, ctx) => {
        const photoHandled = (await getProfilePhotoService?.()?.handleStrangerRevocation?.(plaintext, ctx)) ?? false;
        const statusHandled = (await getPirStatusService?.()?.handleStrangerRevocation?.(plaintext, ctx)) ?? false;
        return photoHandled || statusHandled;
      },
    },
  );
  const deviceLinkService = new DeviceLinkService({
    accountsApi,
    listMyDevices: () => devicesApi.listMyDevices(),
    linkApi: linkSessionsApi,
    ownIdentityStore,
    deviceListStore,
    hardwareKeys: appHardwareKeys,
    replenishPreKeys: () => signalService.replenishLocalPreKeysIfNeeded(),
    ensureSealedSenderRegistered: () => getSealedSenderService?.()?.ensureRegistered() ?? Promise.resolve(),
    catchUpGroups: () => syncService.catchUpAllGroups(),
    requestUsk: () => ownDeviceControl.requestUskIfMissing(),
    requestContactSync: () => contactTrust.requestSync(),
    onUskRotated: afterLocalUskRotation({ contactTrust, ownDeviceControl }),
    groupsCaughtUp: groupCatchUpMarker(),
  });
  signalr.setIdentityEventHandler((ev) => {
    // A contact's (or our own) device list changed: the next send / receive fetches the delta.
    if (ev.kind === "DeviceListChanged" || ev.kind === "PendingDeviceAdded") peerDirectory.invalidate(ev.userId);
    return deviceLinkService.handleEvent(ev);
  });
  syncService.setGroupSenderKeyService(groupSenderKeyService);
  groupSenderKeyService.setOnDeliveryKeyAvailable((gid) => {
    void syncService.flushWaitingForGroupKey(gid).catch(() => undefined);
  });

  return {
    syncService,
    deviceLinkService,
  };
}
