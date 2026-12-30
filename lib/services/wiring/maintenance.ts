import { clearAccountExportCache } from "@/lib/account/account-export-io";
import type { ApiClient } from "@/lib/api/api-client";
import type { AttachmentsApi } from "@/lib/api/attachments-api";
import { HistoryBlobsApi } from "@/lib/api/history-blobs-api";
import type { UsersApi } from "@/lib/api/users-api";
import { backupFilesIo, wipeTempBackups } from "@/lib/backup/backup-file-io";
import { BackupService } from "@/lib/backup/backup-service";
import { applyBackupSettings, readBackupSettings } from "@/lib/backup/backup-settings";
import type { AttachmentStore } from "@/lib/db/attachment-store";
import { BackupStore } from "@/lib/db/backup-store";
import type { ConversationStore } from "@/lib/db/conversation-store";
// eslint-disable-next-line import/no-unresolved -- platform file (database.native.ts / database.web.ts), resolved by Metro
import { sqlCipherDatabase } from "@/lib/db/database";
import type { GroupReceiptStore } from "@/lib/db/group-receipt-store";
import type { GroupStore } from "@/lib/db/group-store";
import { SqlHistoryTransferStore } from "@/lib/db/history-transfer-store";
import type { IdentityStore } from "@/lib/db/identity-store";
import { kekManager } from "@/lib/db/kek-manager";
import type { IMessageStore } from "@/lib/db/message-store";
import { SqlOwnSyncStore } from "@/lib/db/own-sync-store";
import type { OutboxStore } from "@/lib/db/outbox-store";
import type { PendingOutgoingSendStore } from "@/lib/db/pending-outgoing-send-store";
import { ProfileMetaStore } from "@/lib/db/profile-meta-store";
import type { ReactionStore } from "@/lib/db/reaction-store";
import { createMissingMediaFetcher } from "@/lib/history/fetch-missing-media";
import { freeDiskBytes } from "@/lib/history/free-disk";
import { HistoryTransferService } from "@/lib/history/history-transfer-service";
import { appHardwareKeys } from "@/lib/identity/app-hardware-keys";
import type { ContactTrustStore } from "@/lib/identity/contact-trust-store";
import type { DeviceListStore } from "@/lib/identity/device-list-store";
import { deviceListSignerKey } from "@/lib/identity/group-membership-verify";
import type { IdentityAlertStore } from "@/lib/identity/identity-alerts";
import type { OwnIdentityStore } from "@/lib/identity/own-identity-store";
import type { PeerDirectory } from "@/lib/identity/peer-directory";
import { createOutputFile, deleteLocalFile, openExistingFile, type createNativeVaultFileAccess } from "@/lib/media/chunk-file";
import { MEDIA_AT_REST_EXT } from "@/lib/media/media-at-rest";
import type { MediaBlobCacheStore } from "@/lib/media/media-blob-cache";
import type { MediaPlaybackVault } from "@/lib/media/media-playback-vault";
import type { MediaTransferService } from "@/lib/media/media-transfer";
import { activeNames, activeProfile, profileRegistry } from "@/lib/servers/active-profile";
import { createAppProfiles } from "@/lib/servers/app-profiles";
import { reportTrustBlock } from "@/lib/servers/pin-status";
import { appLockStore } from "@/lib/session/app-lock-store";
import { DisappearingService } from "@/lib/session/disappearing/disappearing-service";
import { SqlDisappearingStore } from "@/lib/session/disappearing/disappearing-store";
import { ExpiryReaperManifest } from "@/lib/session/disappearing/expiry-reaper-manifest";
import { catchUpExpiryReaperOnUnlock } from "@/lib/session/disappearing/expiry-reaper-catchup";
import { createExpiryManifestStorage } from "@/lib/session/disappearing/expiry-reaper-manifest-fs";
import type { GroupSenderKeyService } from "@/lib/session/group-sender-key-service";
import type { GroupSyncService } from "@/lib/session/group-sync-service";
import type { SyncService } from "@/lib/session/sync-service";
import nativeBgSync from "gdot-background-sync";

export function wireExpiryReaper() {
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
    void catchUpExpiryReaperOnUnlock({
      runNativeReaper: () => nativeBgSync?.runExpiryReaperNow?.(),
      reloadManifest: () => expiryReaperManifest.reload(),
    });
  });

  return { expiryReaperManifest };
}

export function wireDisappearing(deps: {
  messageStore: IMessageStore;
  reactionStore: ReactionStore;
  attachmentStore: AttachmentStore;
  conversationStore: ConversationStore;
  groupStore: GroupStore;
  outboxStore: OutboxStore;
  mediaBlobCache: MediaBlobCacheStore;
  pendingOutgoingSendStore: PendingOutgoingSendStore;
  groupReceiptStore: GroupReceiptStore;
  mediaVault: MediaPlaybackVault;
  expiryReaperManifest: ExpiryReaperManifest;
  vaultFiles: ReturnType<typeof createNativeVaultFileAccess>;
  identityStore: IdentityStore;
  syncService: SyncService;
  groupSenderKeyService: GroupSenderKeyService;
  usersApi: UsersApi;
  mediaTransfer: MediaTransferService;
}) {
  const {
    messageStore,
    reactionStore,
    attachmentStore,
    conversationStore,
    groupStore,
    outboxStore,
    mediaBlobCache,
    pendingOutgoingSendStore,
    groupReceiptStore,
    mediaVault,
    expiryReaperManifest,
    vaultFiles,
    identityStore,
    syncService,
    groupSenderKeyService,
    usersApi,
    mediaTransfer,
  } = deps;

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

  return { disappearingStore, disappearing };
}

export function wireHistoryAndBackup(deps: {
  apiClient: ApiClient;
  ownIdentityStore: OwnIdentityStore;
  accountsApi: import("@/lib/api/accounts-api").AccountsApi;
  sendSignal: (args: { recipientUserId: string; recipientDeviceId: string; plaintext: string }) => Promise<void>;
  conversationStore: ConversationStore;
  groupStore: GroupStore;
  messageStore: IMessageStore;
  reactionStore: ReactionStore;
  attachmentStore: AttachmentStore;
  groupReceiptStore: GroupReceiptStore;
  disappearingStore: SqlDisappearingStore;
  mediaTransfer: MediaTransferService;
  attachmentsApi: AttachmentsApi;
  disappearing: DisappearingService;
  contactTrustStore: ContactTrustStore;
  deviceListStore: DeviceListStore;
  identityAlerts: IdentityAlertStore;
  peerDirectory: PeerDirectory;
  groupSyncService: GroupSyncService;
  getProfiles: () => ReturnType<typeof createAppProfiles>;
}) {
  const {
    apiClient,
    ownIdentityStore,
    accountsApi,
    sendSignal,
    conversationStore,
    groupStore,
    messageStore,
    reactionStore,
    attachmentStore,
    groupReceiptStore,
    disappearingStore,
    mediaTransfer,
    attachmentsApi,
    disappearing,
    contactTrustStore,
    deviceListStore,
    identityAlerts,
    peerDirectory,
    groupSyncService,
    getProfiles,
  } = deps;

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
        messageStore,
        // sealed-fallback-allow: recipient-download-metadata-check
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
        messageStore,
        // sealed-fallback-allow: recipient-download-metadata-check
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
    serverBinding: () => getProfiles().serverBinding(),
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

  return { historyTransfer, backupService };
}

export function wireProfilesAndStartupSweeps(deps: {
  syncService: SyncService;
  backupService: BackupService;
  historyTransfer: HistoryTransferService;
}) {
  const { syncService, backupService, historyTransfer } = deps;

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
  // SEC-89: flush group messages held waiting for a rotated delivery key after unlock/start.
  appLockStore.onUnlock(() => {
    void syncService.flushWaitingForGroupKey().catch(() => undefined);
    void syncService.flushWaitingForPeerKey().catch(() => undefined);
    void syncService.flushWaitingAnonymousUploads().catch(() => undefined);
  });

  return { profiles, profileMeta };
}
