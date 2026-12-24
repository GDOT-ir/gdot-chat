import { SealedSenderApi } from "@/lib/api/sealed-sender-api";
import { MeshRelayStore } from "@/lib/db/mesh-relay-store";
import { FederatedServerTrustStore } from "@/lib/federation/federated-trust-store";
import { createApiFederationTransport, FederationClient } from "@/lib/federation/federation-client";
import { MeshRelayService } from "@/lib/mesh/mesh-relay-service";
import { getMeshTransport } from "@/lib/mesh/resolve-mesh-transport";
import { AsyncStorageSealedSenderStore, SealedSenderService } from "@/lib/session/sealed-sender-service";
import { LibSignalCutoverService, SqlLibSignalCutoverPersistence } from "@/lib/session/libsignal-cutover";
import { ApiClient } from "@/lib/api/api-client";
import { keyValueSenderKeyShareLog } from "@/lib/session/sender-key-share-log";
import { groupCatchUpMarker } from "@/lib/identity/group-catchup-marker";
import { AttachmentsApi } from "@/lib/api/attachments-api";
import { API_BASE_URL, CLIENT_VERSION, CLIENT_VERSION_CODE, ENABLE_SIGNALR, KT_PUBLIC_KEY_BASE64, LOGIN_ORIGIN, SIGNALR_NOTIFY_HUB_URL, UPDATE_SIGNING_PUBLIC_KEY_BASE64 } from "@/lib/config";
import { KtApi } from "@/lib/api/kt-api";
import { base64ToBytes } from "@/lib/crypto/encoding";
import { ContactTrustStore } from "@/lib/identity/contact-trust-store";
import { BackupStore } from "@/lib/db/backup-store";
import { backupFilesIo, wipeTempBackups } from "@/lib/backup/backup-file-io";
import { clearAccountExportCache } from "@/lib/account/account-export-io";
import { BackupService } from "@/lib/backup/backup-service";
import { INTRANET_LOCAL_BACKUP_ONLY_TOGGLE_ID, makeDynamicDestinationPolicy } from "@/lib/backup/backup-destinations";
import { createExpoApnsAdapter, PushFallbackController } from "@/lib/push/push-transport";
import { UpdateService } from "@/lib/updates/update-service";
import { applyBackupSettings, readBackupSettings } from "@/lib/backup/backup-settings";
import { ContactTrustService } from "@/lib/identity/contact-trust-service";
import { IdentityAlertStore, SqlIdentityAlertPersistence } from "@/lib/identity/identity-alerts";
import { KtVerifier } from "@/lib/identity/kt-verifier";
import { SqlKtStateStore } from "@/lib/identity/kt-state-store";
import { PeerDirectory } from "@/lib/identity/peer-directory";
import { softwareFallbackGuard } from "@/lib/identity/send-block";
import { AuthApi } from "@/lib/api/auth-api";
import { PushApi } from "@/lib/api/push-api";
import { AccountsApi } from "@/lib/api/accounts-api";
import { LinkSessionsApi } from "@/lib/api/link-sessions-api";
import { DeviceLinkService } from "@/lib/identity/device-link-service";
import { afterLocalUskRotation, afterUskAdopted } from "@/lib/identity/usk-rotation";
import { OwnDeviceControl } from "@/lib/identity/own-device-control";
import gdotBackgroundSync from "gdot-background-sync";
import { RemovalCosignService } from "@/lib/identity/removal-cosign-service";
import { RemovalCosignStore } from "@/lib/identity/removal-cosign-store";
import { createChallengeReauthenticator } from "@/lib/auth/registration";
import { DeviceListStore } from "@/lib/identity/device-list-store";
import { OwnIdentityStore } from "@/lib/identity/own-identity-store";
import { DevicesApi } from "@/lib/api/devices-api";
import { MessagesApi } from "@/lib/api/messages-api";
import { SessionResetApi } from "@/lib/api/session-reset-api";
import { SignalRClient, withClientVersionQuery } from "@/lib/api/signalr-client";
import { UsersApi } from "@/lib/api/users-api";
import { randomUUID } from "@/lib/crypto/random-id";
import { GroupsApi } from "@/lib/api/groups-api";
import { READ_RECEIPTS_TOGGLE_ID, useSettingsStore } from "@/stores/settings-store";
import { installMembershipSigning } from "@/lib/session/group-membership-sign";
import { deviceListSignerKey } from "@/lib/identity/group-membership-verify";
import { GroupMikGuard } from "@/lib/session/group-mik-guard";
import { MEMBERSHIP_REJECTED_TEXT, memberLeftNotice, membershipWarningNotice } from "@/lib/session/group-membership-notices";
import { GroupStore } from "@/lib/db/group-store";
import { GroupReceiptStore } from "@/lib/db/group-receipt-store";
import { SenderKeyStore } from "@/lib/db/sender-key-store";
import { LibSignalAdapter } from "@/lib/crypto/libsignal-adapter";
import { LibSignalSenderKeyStore } from "@/lib/db/libsignal-sender-key-store";
import { PreKeyManager } from "@/lib/crypto/pre-key-manager";
import { SignalService } from "@/lib/crypto/signal-service";
import { AttachmentStore } from "@/lib/db/attachment-store";
import { ConversationStore } from "@/lib/db/conversation-store";
import { SqlOwnSyncStore } from "@/lib/db/own-sync-store";
import { CryptoKeyStore } from "@/lib/db/crypto-key-store";
// eslint-disable-next-line import/no-unresolved -- platform file (database.native.ts / database.web.ts), resolved by Metro
import { sqlCipherDatabase } from "@/lib/db/database";
import { DraftStore } from "@/lib/db/draft-store";
import { IdentityStore } from "@/lib/db/identity-store";
import { kekManager } from "@/lib/db/kek-manager";
import { MessageStore } from "@/lib/db/message-store";
import {
  MessageChangeBus,
  withAttachmentChangeNotifications,
  withMessageChangeNotifications,
} from "@/lib/chat/message-change-bus";
import { OutboxStore } from "@/lib/db/outbox-store";
import { PendingReceiptStore } from "@/lib/db/pending-receipt-store";
import { PendingOutgoingSendStore } from "@/lib/db/pending-outgoing-send-store";
import { SqlBlockedSenderStore } from "@/lib/db/blocked-sender-store";
import { EnvelopeQuarantineStore } from "@/lib/db/envelope-quarantine-store";
import { EnvelopeAttemptStore } from "@/lib/db/envelope-attempt-store";
import { ReactionStore } from "@/lib/db/reaction-store";
import { ProfileStore } from "@/lib/db/profile-store";
import { SessionStore } from "@/lib/db/session-store";
import { MediaTransferService } from "@/lib/media/media-transfer";
import { MediaBlobCacheStore } from "@/lib/media/media-blob-cache";
import { createNativeVaultFileAccess, createOutputFile, deleteLocalFile, openExistingFile, wipeMediaPlaybackTemp } from "@/lib/media/chunk-file";
import { HistoryBlobsApi } from "@/lib/api/history-blobs-api";
import { SqlHistoryTransferStore } from "@/lib/db/history-transfer-store";
import { freeDiskBytes } from "@/lib/history/free-disk";
import { createMissingMediaFetcher } from "@/lib/history/fetch-missing-media";
import { HistoryTransferService } from "@/lib/history/history-transfer-service";
import nativeBgSync from "gdot-background-sync";
import { MEDIA_AT_REST_EXT } from "@/lib/media/media-at-rest";
import { DisappearingService } from "@/lib/session/disappearing/disappearing-service";
import { SqlDisappearingStore } from "@/lib/session/disappearing/disappearing-store";
import { ExpiryReaperManifest } from "@/lib/session/disappearing/expiry-reaper-manifest";
import { createExpiryManifestStorage } from "@/lib/session/disappearing/expiry-reaper-manifest-fs";
import { MediaPlaybackVault } from "@/lib/media/media-playback-vault";
import * as GdotEncryptedMedia from "gdot-encrypted-media";
import { authStore } from "@/lib/session/auth-store";
import { SecureStorePendingRevokeStore } from "@/lib/session/pending-revoke-store";
import { appLockStore } from "@/lib/session/app-lock-store";
import { SyncService } from "@/lib/session/sync-service";
import { GroupSenderKeyService } from "@/lib/session/group-sender-key-service";
import { GroupSyncService } from "@/lib/session/group-sync-service";
import { appHardwareKeys } from "@/lib/identity/app-hardware-keys";
import { ProfileMetaStore } from "@/lib/db/profile-meta-store";
import { activeNames, activeProfile, profileRegistry } from "@/lib/servers/active-profile";
import { createAppProfiles } from "@/lib/servers/app-profiles";
import { reportTrustBlock } from "@/lib/servers/pin-status";
import { HardwareWrappedCryptoKeyStore, IdentityKeyProtector } from "@/lib/identity/identity-key-protector";
import {
  HardwareWrappedSenderKeyStore,
  HardwareWrappedSessionStore,
  HardwareWrappedLibSignalSenderKeyStore,
  RecordCipher,
  migrateRecordsToSealed,
} from "@/lib/identity/record-protection";

const signalr = new SignalRClient(authStore);
const apiClient = new ApiClient(authStore);

authStore.onTokensUpdated(() => {
  if (ENABLE_SIGNALR) {
    void signalr.reconnect();
  }
});
const identityStore = new IdentityStore(sqlCipherDatabase);
// Phase 1 step 2: the Signal identity private key is stored hardware-wrapped (SE / StrongBox /
// TEE; software only on devices without hardware) inside SQLCipher; the plaintext copy is dropped from memory on lock.
const cryptoKeyStore = new HardwareWrappedCryptoKeyStore(
  new CryptoKeyStore(sqlCipherDatabase),
  new IdentityKeyProtector(appHardwareKeys),
);
appLockStore.onLock(() => cryptoKeyStore.forgetCachedIdentityKey());
// Phase 1 step 7: this phone's identity hierarchy (MIK/USK public keys, wrapped USK, DSK) and
// the verified signed device lists (migration 015).
const ownIdentityStore = new OwnIdentityStore(sqlCipherDatabase);
const deviceListStore = new DeviceListStore(sqlCipherDatabase);
const accountsApi = new AccountsApi(apiClient);
const linkSessionsApi = new LinkSessionsApi(apiClient);
// No password anywhere: when the refresh token is rejected, re-login with the device keys.
apiClient.setReauthenticator(
  createChallengeReauthenticator({
    db: sqlCipherDatabase,
    identityStore,
    cryptoKeyStore,
    ownIdentityStore,
    hardwareKeys: appHardwareKeys,
    loginOrigin: LOGIN_ORIGIN,
    isUnlocked: () => appLockStore.isUnlocked,
  }),
);
// Decision 2026-12-06 (2): Signal session records and sender-key secrets are sealed with a key
// derived from the hardware-unwrapped identity key, so a copied DB cannot decrypt old chats/groups.
const recordCipher = new RecordCipher(() => cryptoKeyStore.getIdentityPrivateKey());
const sessionStore = new HardwareWrappedSessionStore(new SessionStore(sqlCipherDatabase), recordCipher);
let legacyRecordsSealed = false;
let softwareFallbackAudited = false;
appLockStore.onUnlock(() => {
  // Round 3 decision (3): no grandfathering — keys in software storage on a phone with secure
  // hardware raise the "set this phone up again" warning (HardwareKeyWarning). Once per process.
  if (!softwareFallbackAudited) {
    softwareFallbackAudited = true;
    void appHardwareKeys.auditSoftwareFallback().catch(() => undefined);
  }
  if (legacyRecordsSealed) return;
  void migrateRecordsToSealed(sqlCipherDatabase, recordCipher)
    .then(() => {
      legacyRecordsSealed = true;
    })
    // Not signed in yet / key unavailable: legacy rows stay readable and seal on their next save.
    .catch(() => undefined);
});
const rawLibSignalSenderKeyStore = new LibSignalSenderKeyStore(sqlCipherDatabase);
const libSignalSenderKeyStore = new HardwareWrappedLibSignalSenderKeyStore(rawLibSignalSenderKeyStore, recordCipher);
const crypto = new LibSignalAdapter(
  identityStore,
  cryptoKeyStore,
  sessionStore,
  { senderKeyStore: libSignalSenderKeyStore },
);
const devicesApi = new DevicesApi(apiClient);
const messagesApi = new MessagesApi(apiClient);
const sessionResetApi = new SessionResetApi(apiClient);
const usersApi = new UsersApi(apiClient);
const groupsApi = new GroupsApi(apiClient);
// P2-02 (Option 2): PII-free sidecar manifest for background cryptographic key-shredding
// and .genc/temp file reaping while the app is closed (zero PIN-lock weakening).
const expiryManifestFileName =
  activeNames().profileId === "default"
    ? "expiry-reaper-manifest.json"
    : "expiry-reaper-manifest-p-" + activeNames().profileId + ".json";
const expiryReaperManifest = new ExpiryReaperManifest({
  storage: createExpiryManifestStorage(expiryManifestFileName),
});
void expiryReaperManifest.ensureLoaded().catch(() => undefined);
const expiryManifestPath = expiryReaperManifest.manifestPath();
if (expiryManifestPath) {
  void nativeBgSync?.configureExpiryReaper?.(expiryManifestPath).catch(() => undefined);
}
appLockStore.onUnlock(() => {
  void expiryReaperManifest.reload().catch(() => undefined);
});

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
const mediaBlobCache = new MediaBlobCacheStore(sqlCipherDatabase);
const vaultFiles = createNativeVaultFileAccess();
const mediaVault = new MediaPlaybackVault({
  files: vaultFiles,
  native: {
    registerSession: (params) => GdotEncryptedMedia.registerSession(params),
    unregisterSession: (id) => GdotEncryptedMedia.unregisterSession(id),
    clearAll: () => GdotEncryptedMedia.clearAll(),
  },
});
// Wipe any leftover plaintext temps from older app versions (startup).
void wipeMediaPlaybackTemp().catch(() => undefined);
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
);
// Step 9: identity alerts + KT head are persisted; every device that receives ciphertext comes
// from a verified, MIK-pinned (and, with KT on, logged) device list.
const identityAlerts = new IdentityAlertStore(Date.now, new SqlIdentityAlertPersistence(sqlCipherDatabase));
appLockStore.onUnlock(() => void identityAlerts.hydrate());
const ktVerifier = new KtVerifier({
  source: new KtApi(apiClient),
  publicKey: KT_PUBLIC_KEY_BASE64 ? base64ToBytes(KT_PUBLIC_KEY_BASE64) : null,
  state: new SqlKtStateStore(sqlCipherDatabase),
  alerts: identityAlerts,
  witnessPolicy: () => {
    const p = activeProfile();
    return {
      serverId: p.serverId,
      witnesses: p.ktWitnesses ?? [],
      quorum: p.ktWitnessQuorum ?? 0,
    };
  },
});
const contactTrustStore = new ContactTrustStore(sqlCipherDatabase);
const contactTrustRef: { current: ContactTrustService | null } = { current: null };
const groupKeysRef: { current: GroupSenderKeyService | null } = { current: null };
const peerDirectory = new PeerDirectory({
  accountsApi,
  deviceListStore,
  trustStore: contactTrustStore,
  ownIdentityStore,
  alerts: identityAlerts,
  kt: ktVerifier,
  afterRefresh: async (userId) => {
    await contactTrustRef.current?.migrateLegacy(userId);
  },
  // Round-6 decision 2: a removed / re-keyed device of a member → rotate our group sender keys.
  onDevicesShrunk: async (userId) => {
    await groupKeysRef.current?.rotateForAccountChange(userId);
  },
});
signalService.setDeviceGate(peerDirectory);
// Phase 3 round 2: create / add / remove / leave are always signed on top of the verified chain.
installMembershipSigning(groupsApi, {
  signer: async () => {
    const own = await ownIdentityStore.get();
    if (!own) throw new Error("This phone cannot sign group membership yet");
    return {
      own,
      hardwareKeys: appHardwareKeys,
      deviceListStore,
      mikOf: async (userId: string) => {
        await peerDirectory.verifiedDevices(userId, { force: true });
        const row = await deviceListStore.latest(userId);
        if (!row) throw new Error("This member's device list could not be verified");
        return row.signed.list.mikPublic;
      },
      localOps: (groupId: string) => groupStore.listMembershipOps(groupId),
      isVerified: async (userId: string) => !!(await contactTrust.status(userId)).verified,
    };
  },
  syncGroup: (groupId) => groupSyncService.syncGroup(groupId),
  newGroupId: () => randomUUID(),
});
const sendSignal = async (args: { recipientUserId: string; recipientDeviceId: string; plaintext: string }) => {
  const payload = await signalService.encryptOutgoing(args.recipientUserId, args.recipientDeviceId, args.plaintext);
  await messagesApi.send({
    recipientUserId: payload.recipientUserId,
    recipientDeviceId: payload.recipientDeviceId,
    messageType: payload.messageType,
    ciphertextBase64: payload.ciphertextBase64,
  });
};
const contactTrust = new ContactTrustService({
  directory: peerDirectory,
  trustStore: contactTrustStore,
  ownIdentityStore,
  hardwareKeys: appHardwareKeys,
  alerts: identityAlerts,
  identityStore,
  distribute: sendSignal,
  // Strict-mode acknowledgement / accepted identity: the released devices get our group keys.
  onDevicesReleased: (userId, deviceIds) => groupSenderKeyService.shareOwnKeysWithReleasedDevices(userId, deviceIds),
  // Round 2b: accepting a member's new identity releases them in groups where it did not match.
  onIdentityAccepted: async (userId) => {
    for (const groupId of await groupMikGuard.accept(userId)) {
      await groupSenderKeyService.shareOwnKeyWithUser(groupId, userId).catch(() => undefined);
    }
  },
});
contactTrustRef.current = contactTrust;
const mediaTransferRef: { current: MediaTransferService | null } = { current: null };

const groupSenderKeyService: GroupSenderKeyService = new GroupSenderKeyService({
  store: senderKeyStore,
  libSignal: { provider: crypto.provider, stores: crypto.stores },
  groupStore,
  groupsApi,
  localUserId: "",
  localDeviceId: "",
  assertCanSend: async (groupId) => {
    if (!useSettingsStore.getState().getToggle("group-unverified-block")) return null;
    const me = (await ownIdentityStore.get())?.userId;
    const members = await groupStore.listMembers(groupId, true);
    for (const m of members) {
      if (m.userId === me || m.reviewState !== "pending") continue;
      const status = await contactTrust.status(m.userId).catch(() => null);
      if (!status?.verified) {
        return `Review ${m.username || "the new member"} before sending. Their safety number is not verified.`;
      }
    }
    return null;
  },
  shouldShareWith: async (groupId, userId) => {
    const members = await groupStore.listMembers(groupId, false);
    const m = members.find((x) => x.userId === userId);
    if (m?.authState === "quarantine" || m?.mikMismatch) return false;
    if (!useSettingsStore.getState().getToggle("group-unverified-block")) return true;
    if (!m || m.reviewState !== "pending") return true;
    const status = await contactTrust.status(userId).catch(() => null);
    return !!status?.verified;
  },
  // BUG-08: app open only shares / requests the sender keys that are still missing.
  shareLog: keyValueSenderKeyShareLog(),
  // Round 2b: membership heads in members' messages, and the identity-key check on inbound.
  onPeerMembershipHead: (groupId, userId, head) => groupSyncService.handlePeerMembershipHead(groupId, userId, head),
  checkMemberIdentity: async (groupId, userId) => {
    const r = await groupMikGuard.checkMember(groupId, userId);
    if (r.newMismatch) await groupSenderKeyService.rotateOwnSenderKey(groupId);
  },
  listMemberDevices: async (userId) =>
    (await peerDirectory.sendableDevices(userId)).map((d) => ({ deviceId: d.deviceId })),
  distribute: async ({ recipientUserId, recipientDeviceId, plaintext }) => {
    const payload = await signalService.encryptOutgoing(
      recipientUserId,
      recipientDeviceId,
      plaintext,
    );
    await messagesApi.send({
      recipientUserId: payload.recipientUserId,
      recipientDeviceId: payload.recipientDeviceId,
      messageType: payload.messageType,
      ciphertextBase64: payload.ciphertextBase64,
    });
  },
  messageStore,
  resolveUsername: async (userId) => {
    try {
      return (await usersApi.getProfile(userId)).username;
    } catch {
      return null;
    }
  },
});
groupKeysRef.current = groupSenderKeyService;
// Round 2b: pinned (signed chain) vs current verified master identity key of each group member.
const groupMikGuard = new GroupMikGuard({
  groupStore,
  currentMik: async (userId) => {
    await peerDirectory.verifiedDevices(userId).catch(() => null);
    const trust = await contactTrustStore.get(userId);
    return trust ? (trust.mikChangedTo ?? trust.mikPublic) : null;
  },
  localUserId: () => groupSenderKeyService.getLocalUserId(),
  notice: (groupId, text, key) => groupSenderKeyService.insertSystemNotice(groupId, text, key),
});

// Step 8: USK request / share between this account's own devices (Signal-encrypted).
const ownDeviceControl: OwnDeviceControl = new OwnDeviceControl({
  ownIdentityStore,
  hardwareKeys: appHardwareKeys,
  accountsApi,
  distribute: sendSignal,
  onUskShared: (deviceId) => contactTrust.shareAllWith(deviceId),
  // Round 8: adopted a replaced USK → re-sign cross-signatures, refresh device names.
  onUskAdopted: afterUskAdopted(contactTrust),
  onUskReceived: () => void deviceLinkService.refresh(),
  // Round 9: another own device asks us to co-sign removing a third.
  onRemovalCosign: (request, senderDeviceId) => removalCosignService.receive(request, senderDeviceId),
});
const removalCosignStore = new RemovalCosignStore(sqlCipherDatabase);
const removalCosignService: RemovalCosignService = new RemovalCosignService({
  accountsApi,
  ownIdentityStore,
  hardwareKeys: appHardwareKeys,
  deviceListStore,
  store: removalCosignStore,
  distribute: sendSignal,
  onRemoved: () => deviceLinkService.refresh(),
  onIncomingRequest: () =>
    gdotBackgroundSync
      ?.showLocalNotification?.("Device removal approval requested", "Open Devices to review.")
      .catch(() => undefined),
});
appLockStore.onUnlock(() => void removalCosignService.hydrate().catch(() => undefined));
const groupSyncService = new GroupSyncService({
  groupsApi,
  groupStore,
  senderKeys: groupSenderKeyService,
  // Null until SyncService.start() sets the identity → sync is a no-op before that.
  localUserId: () => groupSenderKeyService.getLocalUserId(),
  membershipSignerKey: () =>
    deviceListSignerKey({
      deviceListStore,
      refresh: (userId) => peerDirectory.verifiedDevices(userId, { force: true }),
      now: Date.now,
    }),
  onMembershipRejected: async (groupId, info) => {
    await groupSenderKeyService.insertSystemNotice(
      groupId,
      MEMBERSHIP_REJECTED_TEXT,
      `gm-reject:${groupId}:${info.reason}:${info.epoch}`,
    );
  },
  onMembershipWarning: async (groupId, info) => {
    const n = membershipWarningNotice(groupId, info);
    await groupSenderKeyService.insertSystemNotice(groupId, n.text, n.key);
  },
  onMembersLeft: async (groupId, departures) => {
    const members = await groupStore.listMembers(groupId, false);
    for (const d of departures) {
      const name = members.find((m) => m.userId === d.userId)?.username || "A member";
      const n = memberLeftNotice(groupId, d.userId, d.epoch, name);
      await groupSenderKeyService.insertSystemNotice(groupId, n.text, n.key);
    }
  },
  mikGuard: { checkGroup: (groupId) => groupMikGuard.checkGroup(groupId) },
  onMembersAdded: async (groupId, userIds) => {
    const members = await groupStore.listMembers(groupId, false);
    for (const id of userIds) {
      const name = members.find((m) => m.userId === id)?.username || "A member";
      const status = await contactTrust.status(id).catch(() => null);
      const state = status?.mikChanged ? "safety number changed" : status?.verified ? "verified" : "not verified";
      await groupSenderKeyService.insertSystemNotice(
        groupId,
        `${name} joined the group. Safety number: ${state}.`,
        `join:${groupId}:${id}:${members.find((m) => m.userId === id)?.joinedAt ?? 0}`,
      );
    }
  },
});
// SEC-01/06: unknown senders trigger one throttled server-truth membership refresh.
groupSenderKeyService.setMembershipRefresher(async (groupId) => {
  await groupSyncService.syncGroup(groupId);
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
      try {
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
    ingestOwnDeviceControl: async (plaintext, ctx) =>
      (await ownDeviceControl.handle(plaintext, ctx)) ||
      (await historyTransfer.handleControl(plaintext, ctx)) ||
      (await contactTrust.handleControl(plaintext, ctx)),
  },
);
const deviceLinkService = new DeviceLinkService({
  accountsApi,
  listMyDevices: () => devicesApi.listMyDevices(),
  linkApi: linkSessionsApi,
  ownIdentityStore,
  deviceListStore,
  hardwareKeys: appHardwareKeys,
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
const mediaTransfer = new MediaTransferService(
  attachmentsApi,
  messageStore,
  attachmentStore,
  conversationStore,
  identityStore,
  (conversation, plaintext) => syncService.encryptAndPost(conversation, plaintext),
  undefined,
  {
    outboxStore,
    mediaBlobCache,
    mediaVault,
    sendGroupPlaintext: (groupId, plaintext) => {
      if (!groupSenderKeyService) {
        return Promise.reject(new Error("Group crypto not ready"));
      }
      return groupSenderKeyService.encryptAndSendGroupPlaintext(groupId, plaintext);
    },
    // PERF-10 follow-up: federated media download/descriptor wiring. Shared by 1:1 (ChatRoom)
    // and groups (GroupRoom) because both use this single MediaTransferService instance.
    // federationClient is created later in this module; resolve it lazily.
    federation: {
      client: {
        downloadFederatedAttachment: (params) => federationClient.downloadFederatedAttachment(params),
      },
      getLocalServerDomain: async () => (await federationClient.getFederationStatus()).serverDomain || null,
    },
  },
);
mediaTransferRef.current = mediaTransfer;
syncService.setMediaTransfer(mediaTransfer);

// Phase 2 round 6: disappearing messages (1:1 and groups, text, media and reactions alike).
const disappearingStore = new SqlDisappearingStore(sqlCipherDatabase);
const disappearing = new DisappearingService({
  store: disappearingStore,
  messageStore,
  reactionStore,
  attachmentStore,
  conversationStore,
  groupStore,
  outboxStore,
  mediaBlobCache,
  pendingSends: pendingOutgoingSendStore,
  groupReceiptStore,
  deleteAttachmentFiles: async (row) => {
    await mediaVault.deleteAttachmentFiles(row);
  },
  checkpoint: async () => {
    await sqlCipherDatabase.getFirst("PRAGMA wal_checkpoint(TRUNCATE)");
  },
  manifest: expiryReaperManifest,
  cancelNotifications: () => nativeBgSync?.cancelAllNotifications() ?? Promise.resolve(false),
  durableUriForAttachment: (attachmentId) => vaultFiles.durableUri(attachmentId, MEDIA_AT_REST_EXT),
  localIdentity: async () => {
    const l = await identityStore.getLocalIdentity();
    return l ? { userId: l.userId, deviceId: l.deviceId } : null;
  },
  sendDirect: (conversation, plaintext) => syncService.encryptAndPost(conversation, plaintext),
  sendGroup: (groupId, plaintext) => groupSenderKeyService.encryptAndSendGroupPlaintext(groupId, plaintext),
  displayName: async (userId) => {
    const c = await conversationStore.getByPeer(userId);
    if (c?.peerUsername) return c.peerUsername;
    try {
      return (await usersApi.getProfile(userId)).username;
    } catch {
      return null;
    }
  },
});
syncService.setDisappearing(disappearing);
mediaTransfer.setDisappearing(disappearing);
mediaVault.setOnShareTempCreated((uri, attachmentId) =>
  disappearing.registerExpiringFile(uri, { attachmentId }),
);

// Phase 3 round 1b: full chat-history transfer to another own ACTIVE device (QR + PIN on the
// sending phone; encrypted segments relayed through /v1/history-blobs).
const historyOwnSyncStore = new SqlOwnSyncStore(sqlCipherDatabase);
const historyTransfer: HistoryTransferService = new HistoryTransferService({
  ownIdentityStore,
  accountsApi,
  hardwareKeys: appHardwareKeys,
  distribute: sendSignal,
  blobs: new HistoryBlobsApi(apiClient),
  store: new SqlHistoryTransferStore(sqlCipherDatabase),
  confirmPin: (pin) => kekManager.confirmPin(pin),
  exportDeps: {
    conversationStore,
    groupStore,
    messageStore,
    reactionStore,
    attachmentStore,
    groupReceiptStore,
    ownSyncStore: historyOwnSyncStore,
    disappearingStore,
    openFile: openExistingFile,
    // Follow-up: media never downloaded on this phone is fetched from the relay before it is copied.
    fetchMissingMedia: createMissingMediaFetcher({
      downloadAttachment: (id) => mediaTransfer.downloadAttachment(id),
      attachmentStore,
      getStatus: (id) => attachmentsApi.getStatus(id),
    }),
  },
  importDeps: {
    conversationStore,
    groupStore,
    messageStore,
    reactionStore,
    attachmentStore,
    groupReceiptStore,
    ownSyncStore: historyOwnSyncStore,
    disappearingStore,
    createOutputFile,
    deleteFile: deleteLocalFile,
  },
  freeDiskBytes,
  onHistoryImported: () => disappearing.schedule(),
  otherJobBusy: () => backupService.isBusy(),
});

// Phase 3 round 3: encrypted backup file (create / restore; share sheet or kept in the app).
const backupService: BackupService = new BackupService({
  store: new BackupStore(sqlCipherDatabase),
  exportDeps: {
    conversationStore,
    groupStore,
    messageStore,
    reactionStore,
    attachmentStore,
    groupReceiptStore,
    ownSyncStore: historyOwnSyncStore,
    disappearingStore,
    openFile: openExistingFile,
    fetchMissingMedia: createMissingMediaFetcher({
      downloadAttachment: (id) => mediaTransfer.downloadAttachment(id),
      attachmentStore,
      getStatus: (id) => attachmentsApi.getStatus(id),
    }),
    trustStore: contactTrustStore,
    deviceListStore,
    alerts: identityAlerts,
    settings: readBackupSettings,
  },
  importDeps: {
    conversationStore,
    groupStore,
    messageStore,
    reactionStore,
    attachmentStore,
    groupReceiptStore,
    ownSyncStore: historyOwnSyncStore,
    disappearingStore,
    createOutputFile,
    deleteFile: deleteLocalFile,
    now: Date.now,
    trustStore: contactTrustStore,
    deviceListStore,
    alerts: identityAlerts,
    ownUskPublic: async () => (await ownIdentityStore.get())?.uskPublic ?? null,
    membershipSignerKey: () =>
      deviceListSignerKey({
        deviceListStore,
        refresh: (userId) => peerDirectory.verifiedDevices(userId, { force: true }),
        now: Date.now,
      }),
  },
  ownIdentity: async () => {
    const own = await ownIdentityStore.get();
    return own ? { userId: own.userId, deviceId: own.deviceId } : null;
  },
  confirmPin: (pin) => kekManager.confirmPin(pin),
  // Round 4: backups are bound to this profile's server (declared below; called only at run time).
  serverBinding: () => profiles.serverBinding(),
  sweep: () => disappearing.sweep(),
  historyBusy: () => historyTransfer.transferBusy(),
  files: backupFilesIo,
  freeDiskBytes,
  applySettings: applyBackupSettings,
  onRestored: () => {
    disappearing.schedule();
    void groupSyncService.syncAll?.().catch(() => undefined);
  },
  now: Date.now,
  app: "gdot-chat",
});
// Round 4: server profiles. The registry is created on first start / upgrade (the default profile
// keeps every old name, so nothing moves). After each unlock the database must belong to this
// profile's server; then the server's info refreshes pins (signed rotations) and binds the id.
const profiles = createAppProfiles(appHardwareKeys);
const profileMeta = new ProfileMetaStore(sqlCipherDatabase);
void profileRegistry()
  .ensure()
  // Learn / check the server's id (QR tags, backups) and apply signed pin rotations early; the
  // database binding itself is checked after unlock.
  .then(() => profiles.refreshActive())
  .catch(() => undefined);
async function checkProfileBinding(): Promise<void> {
  const p = activeProfile();
  const bind = await profileMeta.checkAndBind(p.id, p.serverId, Date.now());
  if (!bind.ok) {
    reportTrustBlock({ code: "SERVER_CHANGED", expected: bind.expected, got: bind.got });
    await syncService.stop();
    return;
  }
  const r = await profiles.refreshActive();
  if (!r.ok) {
    if (r.block.code === "SERVER_CHANGED") await syncService.stop();
    return;
  }
  if (r.boundNow) {
    const after = activeProfile();
    const again = await profileMeta.checkAndBind(after.id, after.serverId, Date.now());
    if (!again.ok) {
      reportTrustBlock({ code: "SERVER_CHANGED", expected: again.expected, got: again.got });
      await syncService.stop();
    }
  }
}
appLockStore.onUnlock(() => void checkProfileBinding().catch(() => undefined));

// An interrupted restore is undone (all or nothing) once the database is open again.
appLockStore.onUnlock(() => void backupService.resumeOrRollback().catch(() => undefined));
void wipeTempBackups();
// SEC-27: erase any plaintext GDPR export left in the cache if the app was killed with the share sheet open.
void clearAccountExportCache().catch(() => undefined);
// Continue an interrupted transfer once the database is open again.
appLockStore.onUnlock(() => void historyTransfer.resume().catch(() => undefined));

const sealedSenderApi = new SealedSenderApi(apiClient);
const sealedSenderService = new SealedSenderService({
  api: sealedSenderApi,
  store: new AsyncStorageSealedSenderStore(activeProfile().id),
  libSignal: { provider: crypto.provider, stores: crypto.stores },
  getServerConfig: () => {
    const prof = activeProfile();
    if (!prof.serverId || (!prof.libSignalTrustRootPublicKey && !prof.senderCertPublicKey)) return null;
    return {
      serverId: prof.serverId,
      senderCertPublicKey: prof.senderCertPublicKey ?? null,
      libSignalTrustRootPublicKey: prof.libSignalTrustRootPublicKey ?? null,
    };
  },
  getLocalIdentity: async () => {
    const local = await identityStore.getLocalIdentity();
    const priv = await cryptoKeyStore.getIdentityPrivateKey();
    if (!local || !priv) return null;
    return {
      userId: local.userId,
      deviceId: local.deviceId,
      identityPublicKey: local.identityKeyPublic,
      identityPrivateKey: priv,
    };
  },
  lookupVerifiedDevice: async (userId: string, deviceId: string) => {
    try {
      const identityKey = await peerDirectory.requireSendable(userId, deviceId);
      return { active: true, identityKey };
    } catch {
      return null;
    }
  },
});
syncService.setSealedSender(sealedSenderService);
groupSenderKeyService.setSealedSender(sealedSenderService, async (groupId: string) => {
  const members = await groupStore.listMembers(groupId, true);
  const targets: { userId: string; deviceId: string }[] = [];
  for (const m of members) {
    const devs = await peerDirectory.sendableDevices(m.userId);
    for (const d of devs) targets.push({ userId: m.userId, deviceId: d.deviceId });
  }
  return targets;
});
mediaTransfer.setSealedSender(sealedSenderApi, () => sealedSenderService.isConfigured());
const libSignalCutover = new LibSignalCutoverService({
  persistence: new SqlLibSignalCutoverPersistence(sqlCipherDatabase),
  hasLocalIdentity: async () => Boolean(await identityStore.getLocalIdentity()),
  sessionStore,
  libSignalSenderKeyStore,
  clearCryptoCache: () => crypto.clearCache(),
  replenishPreKeys: () => signalService.replenishLocalPreKeysIfNeeded(),
});
appLockStore.onUnlock(() => void libSignalCutover.runIfNeeded().catch(() => undefined));
appLockStore.onUnlock(() => void sealedSenderService.ensureRegistered().catch(() => undefined));

const pushApi = new PushApi(apiClient);
const updateService = new UpdateService({
  apiBaseUrl: API_BASE_URL,
  currentVersionName: CLIENT_VERSION,
  fallbackVersionCode: CLIENT_VERSION_CODE,
  updateSigningPublicKeyBase64: UPDATE_SIGNING_PUBLIC_KEY_BASE64,
});
const pushController = new PushFallbackController({
  api: pushApi,
  getHubUrl: () => withClientVersionQuery(SIGNALR_NOTIFY_HUB_URL, CLIENT_VERSION),
  getAccessToken: () => authStore.getAccessToken(),
  getNotifyToken: () => authStore.getNotifyToken(),
  clientVersion: CLIENT_VERSION,
  fcmAdapter: createExpoApnsAdapter(),
  onSwitchoverSync: () => syncService.pullPending(),
});
// N4-09 Option 3: always zeroize KEK-unwrapped full session tokens on lock; notify token remains
// readable in SecureStore for background wake alerts while locked.
appLockStore.onLock(() => authStore.lock());
const authApiInstance = new AuthApi(apiClient);
// After unlock, if an upgraded account has no notify token yet, mint one automatically.
appLockStore.onUnlock(() => {
  void (async () => {
    if (!authStore.isUnlocked()) return;
    const access = await authStore.getAccessToken();
    if (!access) return;
    const existing = await authStore.getNotifyToken();
    if (existing) return;
    const minted = await authApiInstance.issueNotifyToken();
    await authStore.setNotifyToken(minted.notifyToken, minted.expiresAt);
  })().catch(() => undefined);
});

const federatedTrustStore = new FederatedServerTrustStore(sqlCipherDatabase);
const federationClient = new FederationClient(
  createApiFederationTransport({
    get: apiClient.get.bind(apiClient),
    post: apiClient.post.bind(apiClient),
    baseUrl: API_BASE_URL,
    getAccessToken: () => authStore.getAccessToken(),
  }),
  federatedTrustStore,
);

const meshRelayStore = new MeshRelayStore(sqlCipherDatabase);
const meshRelayService = new MeshRelayService({
  transport: getMeshTransport(),
  store: meshRelayStore,
  messageStore,
  isTombstoned: (clientId) => disappearing.isGone({ clientId }),
  onIncomingMessage: (msg) => {
    messageChangeBus.emit(msg.conversationId);
  },
});
appLockStore.onUnlock(() => void meshRelayService.initialize().catch(() => undefined));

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
  apiClient,
  authApi: authApiInstance,
  accountsApi,
  linkSessionsApi,
  ownDeviceControl,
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
  meshRelayStore,
  meshRelayService,
  backupDestinationPolicy: makeDynamicDestinationPolicy(() => useSettingsStore.getState().getToggle(INTRANET_LOCAL_BACKUP_ONLY_TOGGLE_ID)),
  removalCosignStore,
  removalCosignService,
  deviceLinkService,
  identityAlerts,
  ktVerifier,
  contactTrustStore,
  peerDirectory,
  contactTrust,
  ownIdentityStore,
  deviceListStore,
  devicesApi,
  messagesApi,
  usersApi,
  groupsApi,
  groupStore,
  senderKeyStore,
  signalr,
  identityStore,
  cryptoKeyStore,
  profileStore: new ProfileStore(sqlCipherDatabase),
  draftStore: new DraftStore(sqlCipherDatabase),
  sessionStore,
  messageStore,
  outboxStore,
  mediaBlobCache,
  mediaVault,
  reactionStore,
  conversationStore,
  envelopeQuarantineStore,
  blockedSenderStore,
  envelopeAttemptStore,
  sessionResetApi,
  attachmentStore,
  attachmentsApi,
  mediaTransfer,
  crypto,
  preKeyManager,
  signalService,
  syncService,
  groupSenderKeyService,
  groupSyncService,
};

export type AppServices = typeof appServices;
