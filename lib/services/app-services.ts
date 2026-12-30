import { INTRANET_LOCAL_BACKUP_ONLY_TOGGLE_ID, makeDynamicDestinationPolicy } from "@/lib/backup/backup-destinations";
// eslint-disable-next-line import/no-unresolved -- platform file (database.native.ts / database.web.ts), resolved by Metro
import { sqlCipherDatabase } from "@/lib/db/database";
import { DraftStore } from "@/lib/db/draft-store";
import { kekManager } from "@/lib/db/kek-manager";
import { ProfilePhotoApi } from "@/lib/api/profile-photo-api";
import { SqlPirStatusStore } from "@/lib/db/pir-status-store";
import { SqlProfilePhotoStore } from "@/lib/db/profile-photo-store";
import { ProfileStore } from "@/lib/db/profile-store";
import { DiskProfilePhotoFileStore } from "@/lib/profile/profile-photo-file-store";
import { ProfilePhotoService } from "@/lib/profile/profile-photo-service";
import { sendDirectProfileControl, sendOwnProfileControl } from "@/lib/profile/profile-photo-transport";
import type { FederationClient } from "@/lib/federation/federation-client";
import { normalizeServerDomain } from "@/lib/federation/handle-parser";
import type { HistoryTransferService } from "@/lib/history/history-transfer-service";
import { appHardwareKeys } from "@/lib/identity/app-hardware-keys";
import type { DeviceLinkService } from "@/lib/identity/device-link-service";
import { activeProfileId } from "@/lib/servers/active-profile";
import type { createAppProfiles } from "@/lib/servers/app-profiles";
import type { SealedSenderService } from "@/lib/session/sealed-sender-service";
import { appLockStore } from "@/lib/session/app-lock-store";
import { authStore } from "@/lib/session/auth-store";
import { SecureStorePendingRevokeStore } from "@/lib/session/pending-revoke-store";
import { useSettingsStore } from "@/stores/settings-store";
import { createPirStatusKeyProvider, PirStatusDistributionManager } from "@/lib/status/pir-status-distribution";
import { usePirStatusStore } from "@/stores/pir-status-store";
import { PirStatusService } from "@/lib/status/pir-status-service";
import { createApiPirTransport, createNativePirCryptoAdapter } from "@/lib/status/pir-status-transport";

import {
  wireCoreAndCrypto,
  wireIdentityAndGroups,
  wireSealedSenderAndCutover,
} from "./wiring/crypto-identity";
import {
  wireDisappearing,
  wireExpiryReaper,
  wireHistoryAndBackup,
  wireProfilesAndStartupSweeps,
} from "./wiring/maintenance";
import { wireMediaTransfer, wireMediaVault } from "./wiring/media";
import { wireFederationAndMesh } from "./wiring/mesh-federation";
import { GroupMemberKtVerifier } from "@/lib/session/group-member-display";
import {
  wireCoreStores,
  wirePostVaultStoresAndSignal,
  wireSyncAndLinking,
} from "./wiring/messaging-sync";
import { wirePushAndUpdates } from "./wiring/push";

// Construction, hook registration, setter wiring, and startup sweeps run in exact original order.
// Locked by __tests__/ui/app-services-startup-order.test.tsx.
const core = wireCoreAndCrypto();
const { expiryReaperManifest } = wireExpiryReaper();
const stores = wireCoreStores({ core, expiryReaperManifest });
const { mediaBlobCache, vaultFiles, mediaVault } = wireMediaVault();
const postVault = wirePostVaultStoresAndSignal({
  core,
  expiryReaperManifest,
  messageChangeBus: stores.messageChangeBus,
});

const deviceLinkRef: { current: DeviceLinkService | null } = { current: null };
const historyTransferRef: { current: HistoryTransferService | null } = { current: null };
const profilesRef: { current: ReturnType<typeof createAppProfiles> | null } = { current: null };
const federationClientRef: { current: FederationClient | null } = { current: null };
const sealedSenderRef: { current: SealedSenderService | null } = { current: null };
const profilePhotoServiceRef: { current: ProfilePhotoService | null } = { current: null };
const pirStatusServiceRef: { current: PirStatusService | null } = { current: null };

const localServerDomainCache = new Map<string, string | null>();
const getLocalServerDomain = async (): Promise<string | null> => {
  const key = (() => {
    try {
      return activeProfileId();
    } catch {
      return "default";
    }
  })();
  if (localServerDomainCache.has(key)) {
    return localServerDomainCache.get(key) ?? null;
  }
  try {
    const info = await core.apiClient.get<{ serverDomain?: string | null }>("/server/info");
    const domain = normalizeServerDomain(info?.serverDomain ?? null);
    localServerDomainCache.set(key, domain);
    return domain;
  } catch {
    return null;
  }
};

const identity = wireIdentityAndGroups({
  core,
  signalService: postVault.signalService,
  groupStore: stores.groupStore,
  senderKeyStore: stores.senderKeyStore,
  messageStore: stores.messageStore,
  getDeviceLinkService: () => deviceLinkRef.current!,
  getConversationStore: () => postVault.conversationStore,
  getLocalServerDomain,
  getProfilePhotoService: () => profilePhotoServiceRef.current,
  getPirStatusService: () => pirStatusServiceRef.current,
});

const { syncService, deviceLinkService } = wireSyncAndLinking({
  core,
  stores,
  postVault,
  identity,
  signalService: postVault.signalService,
  mediaBlobCache,
  getHistoryTransfer: () => historyTransferRef.current!,
  getSealedSenderService: () => sealedSenderRef.current,
  getProfilePhotoService: () => profilePhotoServiceRef.current,
  getPirStatusService: () => pirStatusServiceRef.current,
});
deviceLinkRef.current = deviceLinkService;

const { mediaTransfer } = wireMediaTransfer({
  attachmentsApi: postVault.attachmentsApi,
  messageStore: stores.messageStore,
  attachmentStore: postVault.attachmentStore,
  conversationStore: postVault.conversationStore,
  identityStore: core.identityStore,
  outboxStore: stores.outboxStore,
  mediaBlobCache,
  mediaVault,
  syncService,
  groupSenderKeyService: identity.groupSenderKeyService,
  groupStore: stores.groupStore,
  mediaTransferRef: identity.mediaTransferRef,
  getFederationClient: () => federationClientRef.current!,
});

const { disappearingStore, disappearing } = wireDisappearing({
  messageStore: stores.messageStore,
  reactionStore: postVault.reactionStore,
  attachmentStore: postVault.attachmentStore,
  conversationStore: postVault.conversationStore,
  groupStore: stores.groupStore,
  outboxStore: stores.outboxStore,
  mediaBlobCache,
  pendingOutgoingSendStore: stores.pendingOutgoingSendStore,
  groupReceiptStore: stores.groupReceiptStore,
  mediaVault,
  expiryReaperManifest,
  vaultFiles,
  identityStore: core.identityStore,
  syncService,
  groupSenderKeyService: identity.groupSenderKeyService,
  usersApi: core.usersApi,
  mediaTransfer,
});

const { historyTransfer, backupService } = wireHistoryAndBackup({
  apiClient: core.apiClient,
  ownIdentityStore: core.ownIdentityStore,
  accountsApi: core.accountsApi,
  sendSignal: identity.sendSignal,
  conversationStore: postVault.conversationStore,
  groupStore: stores.groupStore,
  messageStore: stores.messageStore,
  reactionStore: postVault.reactionStore,
  attachmentStore: postVault.attachmentStore,
  groupReceiptStore: stores.groupReceiptStore,
  disappearingStore,
  mediaTransfer,
  attachmentsApi: postVault.attachmentsApi,
  disappearing,
  contactTrustStore: identity.contactTrustStore,
  deviceListStore: core.deviceListStore,
  identityAlerts: identity.identityAlerts,
  peerDirectory: identity.peerDirectory,
  groupSyncService: identity.groupSyncService,
  getProfiles: () => profilesRef.current!,
});
historyTransferRef.current = historyTransfer;

const { profiles, profileMeta } = wireProfilesAndStartupSweeps({
  syncService,
  backupService,
  historyTransfer,
});
profilesRef.current = profiles;

const { sealedSenderApi, sealedSenderService, libSignalCutover } = wireSealedSenderAndCutover({
  core,
  identity,
  signalService: postVault.signalService,
  groupStore: stores.groupStore,
  syncService,
  mediaTransfer,
});
sealedSenderRef.current = sealedSenderService;

const { pushApi, updateService, pushController, authApiInstance } = wirePushAndUpdates({
  apiClient: core.apiClient,
  syncService,
});

const { federatedTrustStore, federationClient, meshRelayStore, meshRelayService } =
  wireFederationAndMesh({
    apiClient: core.apiClient,
    messageStore: stores.messageStore,
    disappearing,
    messageChangeBus: stores.messageChangeBus,
    ownIdentityStore: core.ownIdentityStore,
    contactTrustStore: identity.contactTrustStore,
    deviceListStore: core.deviceListStore,
    hardwareKeys: appHardwareKeys,
  });
federationClientRef.current = federationClient;
identity.groupSyncService.setFederationClient(federationClient);
const groupMemberKtVerifier = new GroupMemberKtVerifier({
  lookup: async (handle) => {
    const res = await federationClient.lookupFederatedUser(handle);
    return res ? { userId: res.userId } : null;
  },
  groupStore: stores.groupStore,
});

const profileStore = new ProfileStore(sqlCipherDatabase);
const profilePhotoStore = new SqlProfilePhotoStore(sqlCipherDatabase);
const profilePhotoApi = new ProfilePhotoApi(core.apiClient);
const profilePhotoFileStore = new DiskProfilePhotoFileStore();
const profilePhotoService: ProfilePhotoService = new ProfilePhotoService({
  store: profilePhotoStore,
  profileStore,
  api: profilePhotoApi,
  files: profilePhotoFileStore,
  blockedSenderStore: stores.blockedSenderStore,
  audience: {
    listAcceptedPeerUserIds: async () => (await postVault.conversationStore.listAll()).map((c) => c.peerUserId),
    listActiveGroups: async () => {
      const groups = await stores.groupStore.listGroups();
      const out: { groupId: string; memberUserIds: string[] }[] = [];
      for (const g of groups) {
        if (g.inviteState === "pending") continue;
        const members = await stores.groupStore.listMembers(g.id, true);
        out.push({ groupId: g.id, memberUserIds: members.map((m) => m.userId) });
      }
      return out;
    },
    listPendingMessageRequestUserIds: async () => {
      const rows = await stores.envelopeQuarantineStore.listPendingMessageRequests();
      const ids = new Set<string>();
      for (const r of rows) {
        if (r.senderUserId) ids.add(r.senderUserId);
      }
      return Array.from(ids);
    },
    listActiveOwnDeviceIds: async () => {
      const devices = await core.devicesApi.listMyDevices().catch(() => []);
      return devices.map((d) => d.deviceId);
    },
    getLocalIdentity: async () => {
      const id = await core.identityStore.getLocalIdentity();
      return id ? { userId: id.userId, deviceId: id.deviceId } : null;
    },
  },
  transport: {
    sendDirectControl: (peerUserId, plaintext) =>
      sendDirectProfileControl(
        {
          sendableDevices: (uid) => identity.peerDirectory.sendableDevices(uid),
          encryptOutgoing: (uid, did, pt) => postVault.signalService.encryptOutgoing(uid, did, pt),
          getSealedSender: () => sealedSenderService,
        },
        peerUserId,
        plaintext,
      ),
    sendGroupControl: async (groupId, plaintext) => {
      await identity.groupSenderKeyService.encryptAndSendGroupPlaintext(groupId, plaintext);
    },
    sendOwnDeviceControl: (deviceId, plaintext) =>
      sendOwnProfileControl(
        {
          getLocalIdentity: async () => {
            const local = await core.identityStore.getLocalIdentity();
            return local ? { userId: local.userId, deviceId: local.deviceId } : null;
          },
          encryptOutgoing: (uid, did, pt) => postVault.signalService.encryptOutgoing(uid, did, pt),
          getSealedSender: () => sealedSenderService,
        },
        deviceId,
        plaintext,
      ),
  },
});
profilePhotoServiceRef.current = profilePhotoService;

const pirStatusStore = new SqlPirStatusStore(sqlCipherDatabase);
const pirStatusTransport = createApiPirTransport(core.apiClient);
const pirStatusDistribution = new PirStatusDistributionManager({
  store: pirStatusStore,
  blockedSenderStore: stores.blockedSenderStore,
  audience: {
    listAcceptedConversationPeerIds: async () => (await postVault.conversationStore.listAll()).map((c) => c.peerUserId),
    listActiveGroupMemberIds: async () => {
      const groups = await stores.groupStore.listGroups();
      const out: { groupId: string; userIds: string[] }[] = [];
      for (const g of groups) {
        if (g.inviteState === "pending") continue;
        const members = await stores.groupStore.listMembers(g.id, true);
        out.push({ groupId: g.id, userIds: members.map((m) => m.userId) });
      }
      return out;
    },
    listBlockedUserIds: async () => {
      const rows = await stores.blockedSenderStore.list();
      return rows.map((r) => r.senderUserId).filter((u): u is string => typeof u === "string" && u.length > 0);
    },
    listActiveOwnDeviceIds: async () => {
      const devices = await core.devicesApi.listMyDevices().catch(() => []);
      return devices.map((d) => d.deviceId);
    },
    getLocalIdentity: async () => {
      const id = await core.identityStore.getLocalIdentity();
      return id ? { userId: id.userId, deviceId: id.deviceId } : null;
    },
    getLocalServerDomain,
  },
  transport: {
    sendDirectControl: (peerUserId, plaintext) =>
      sendDirectProfileControl(
        {
          sendableDevices: (uid) => identity.peerDirectory.sendableDevices(uid),
          encryptOutgoing: (uid, did, pt) => postVault.signalService.encryptOutgoing(uid, did, pt),
          getSealedSender: () => sealedSenderService,
        },
        peerUserId,
        plaintext,
      ),
    sendGroupControl: async (groupId, plaintext) => {
      await identity.groupSenderKeyService.encryptAndSendGroupPlaintext(groupId, plaintext);
    },
    sendOwnDeviceControl: (deviceId, plaintext) =>
      sendOwnProfileControl(
        {
          getLocalIdentity: async () => {
            const local = await core.identityStore.getLocalIdentity();
            return local ? { userId: local.userId, deviceId: local.deviceId } : null;
          },
          encryptOutgoing: (uid, did, pt) => postVault.signalService.encryptOutgoing(uid, did, pt),
          getSealedSender: () => sealedSenderService,
        },
        deviceId,
        plaintext,
      ),
  },
  slotApi: {
    getMySlotIndex: async () => (await pirStatusTransport.getMeta()).mySlotIndex,
    rotateSlot: async () => {
      const res = await pirStatusTransport.deleteSlot?.();
      return typeof res?.newSlotIndex === "number" ? res.newSlotIndex : null;
    },
  },
  onPeerRemoved: (uid) => usePirStatusStore.getState().removeContactStatus(uid),
});
const pirStatusService = new PirStatusService({
  crypto: createNativePirCryptoAdapter(),
  transport: pirStatusTransport,
  keys: createPirStatusKeyProvider(pirStatusStore),
  getContacts: () => pirStatusDistribution.getContacts(),
  distribution: pirStatusDistribution,
});
pirStatusServiceRef.current = pirStatusService;
syncService.addPeerDeliveryKeyListener(() => {
  void profilePhotoService.flushPending().catch(() => undefined);
  void pirStatusService.flushPending().catch(() => undefined);
});

export const appServices = {
  authStore,
  profiles,
  profileMeta,
  disappearing,
  expiryReaperManifest,
  pendingRevokes: new SecureStorePendingRevokeStore(),
  appLockStore,
  kekManager,
  hardwareKeys: appHardwareKeys,
  db: sqlCipherDatabase,
  apiClient: core.apiClient,
  authApi: authApiInstance,
  accountsApi: core.accountsApi,
  linkSessionsApi: core.linkSessionsApi,
  ownDeviceControl: identity.ownDeviceControl,
  historyTransfer,
  backupService,
  pushApi,
  updateService,
  pushController,
  sealedSenderApi,
  sealedSenderService,
  libSignalCutover,
  federatedTrustStore,
  federationClient,
  getLocalServerDomain,
  meshRelayStore,
  meshRelayService,
  backupDestinationPolicy: makeDynamicDestinationPolicy(() => useSettingsStore.getState().getToggle(INTRANET_LOCAL_BACKUP_ONLY_TOGGLE_ID)),
  notificationRouteStore: identity.notificationRouteStore,
  messageNotificationCoordinator: identity.messageNotificationCoordinator,
  removalCosignStore: identity.removalCosignStore,
  removalCosignService: identity.removalCosignService,
  deviceLinkService,
  identityAlerts: identity.identityAlerts,
  ktVerifier: identity.ktVerifier,
  contactTrustStore: identity.contactTrustStore,
  peerDirectory: identity.peerDirectory,
  contactTrust: identity.contactTrust,
  ownIdentityStore: core.ownIdentityStore,
  deviceListStore: core.deviceListStore,
  devicesApi: core.devicesApi,
  messagesApi: core.messagesApi,
  usersApi: core.usersApi,
  groupsApi: core.groupsApi,
  groupStore: stores.groupStore,
  senderKeyStore: stores.senderKeyStore,
  signalr: core.signalr,
  identityStore: core.identityStore,
  cryptoKeyStore: core.cryptoKeyStore,
  profileStore,
  profilePhotoStore,
  profilePhotoApi,
  profilePhotoService,
  pirStatusStore,
  pirStatusService,
  draftStore: new DraftStore(sqlCipherDatabase),
  sessionStore: core.sessionStore,
  messageStore: stores.messageStore,
  outboxStore: stores.outboxStore,
  mediaBlobCache,
  mediaVault,
  reactionStore: postVault.reactionStore,
  conversationStore: postVault.conversationStore,
  envelopeQuarantineStore: stores.envelopeQuarantineStore,
  blockedSenderStore: stores.blockedSenderStore,
  envelopeAttemptStore: stores.envelopeAttemptStore,
  sessionResetApi: core.sessionResetApi,
  attachmentStore: postVault.attachmentStore,
  attachmentsApi: postVault.attachmentsApi,
  mediaTransfer,
  crypto: core.crypto,
  preKeyManager: postVault.preKeyManager,
  signalService: postVault.signalService,
  syncService,
  groupSenderKeyService: identity.groupSenderKeyService,
  groupSyncService: identity.groupSyncService,
  groupMemberKtVerifier,
};

export type AppServices = typeof appServices;
