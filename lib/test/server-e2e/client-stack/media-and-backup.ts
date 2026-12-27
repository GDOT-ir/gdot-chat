/**
 * In-memory media transfer, chat-history transfer, and encrypted backup services
 * wired to the real attachments and history-blob APIs.
 */
import { sha256 } from "@noble/hashes/sha256";
import { HistoryBlobsApi } from "@/lib/api/history-blobs-api";
import type { BackupSettings } from "@/lib/backup/backup-records";
import { BackupService } from "@/lib/backup/backup-service";
import { MemoryBackupStore } from "@/lib/db/backup-store";
import { MemoryHistoryTransferStore } from "@/lib/db/history-transfer-store";
import { createMissingMediaFetcher } from "@/lib/history/fetch-missing-media";
import { HistoryTransferService } from "@/lib/history/history-transfer-service";
import { concatBytes } from "@/lib/identity/bytes";
import { deviceListSignerKey } from "@/lib/identity/group-membership-verify";
import type { HardwareKeys } from "@/lib/identity/hardware-keys";
import { MediaTransferService } from "@/lib/media/media-transfer";
import { MemoryRandomAccessFile } from "@/lib/media/random-access-file";
import type { PhoneStores } from "@/lib/test/memory-phone";
import type { ApiBundle } from "./api-and-identity";
import type { MessagingStack } from "./messaging-services";

export function createMediaHistoryBackupStack(params: {
  label: string;
  enableMedia?: boolean;
  stores: PhoneStores;
  signingKeys: HardwareKeys | null;
  apis: ApiBundle;
  messaging: MessagingStack;
}) {
  const { label, enableMedia, stores, signingKeys, apis, messaging } = params;
  const { apiClient, accountsApi, attachmentsApi } = apis;
  const {
    groupStore,
    messageStore,
    conversationStore,
    identityStore,
  } = stores;
  const {
    syncService,
    groupSenderKeyService,
    disappearing,
    disappearingStore,
    disappearingClock,
    ownSyncStore,
    peerDirectory,
    identityAlerts,
    sendSignal,
  } = messaging;

  /** In-memory media files: `mediaFiles.set(uri, bytes)` before sending; downloads land in `downloads`. */
  const mediaFiles = new Map<string, Uint8Array>();
  const mediaDownloads = new Map<string, MemoryRandomAccessFile>();
  let mediaTransfer: MediaTransferService | null = null;
  if (enableMedia) {
    mediaTransfer = new MediaTransferService(
      attachmentsApi,
      messageStore,
      stores.attachmentStore,
      conversationStore,
      identityStore,
      (conversation, plaintext) => syncService.encryptAndPost(conversation, plaintext),
      {
        openExistingFile: async (uri) => {
          const b = mediaFiles.get(uri);
          if (!b) throw new Error(`no test file ${uri}`);
          return new MemoryRandomAccessFile(b);
        },
        createOutputFile: async (id, _e, size) => {
          const f = new MemoryRandomAccessFile(new Uint8Array(size));
          mediaDownloads.set(id, f);
          return { file: f, uri: `mem://${label}/${id}` };
        },
      },
      {
        outboxStore: stores.outboxStore,
        sendGroupPlaintext: (groupId, plaintext) => groupSenderKeyService.encryptAndSendGroupPlaintext(groupId, plaintext),
      },
    );
    syncService.setMediaTransfer(mediaTransfer);
    mediaTransfer.setDisappearing(disappearing);
  }

  // Phase 3 round 1b: chat-history transfer, wired like the app (memory transfer store, the real
  // history-blob API; the app PIN is a test value; media files live in the maps above).
  const historyPin = { value: "2468" };
  const historyStore = new MemoryHistoryTransferStore();
  const historyBlobsApi = new HistoryBlobsApi(apiClient);
  const memFile = async (uri: string) => {
    const b = mediaFiles.get(uri);
    if (b) return new MemoryRandomAccessFile(b);
    const id = uri.split("/").pop() ?? "";
    const f = mediaDownloads.get(id);
    if (f && uri === `mem://${label}/${id}`) return new MemoryRandomAccessFile(f.bytes().slice());
    throw new Error(`no test file ${uri}`);
  };
  const historyTransfer: HistoryTransferService = new HistoryTransferService({
    ownIdentityStore: stores.ownIdentityStore,
    accountsApi,
    hardwareKeys: signingKeys!,
    distribute: sendSignal,
    blobs: historyBlobsApi,
    store: historyStore,
    confirmPin: async (pin) => {
      if (pin !== historyPin.value) throw new Error("AUTH_FAILED");
    },
    exportDeps: {
      conversationStore,
      groupStore,
      messageStore,
      reactionStore: stores.reactionStore,
      attachmentStore: stores.attachmentStore,
      groupReceiptStore: stores.groupReceiptStore,
      ownSyncStore,
      disappearingStore,
      openFile: memFile,
      // Like the app: fetch media this phone never downloaded (only phones with media wired).
      fetchMissingMedia: mediaTransfer
        ? createMissingMediaFetcher({ downloadAttachment: (id) => mediaTransfer!.downloadAttachment(id), attachmentStore: stores.attachmentStore, messageStore: stores.messageStore, getStatus: (id) => attachmentsApi.getStatus(id) })
        : null,
    },
    importDeps: {
      conversationStore,
      groupStore,
      messageStore,
      reactionStore: stores.reactionStore,
      attachmentStore: stores.attachmentStore,
      groupReceiptStore: stores.groupReceiptStore,
      ownSyncStore,
      disappearingStore,
      createOutputFile: async (id, _e, size) => {
        const f = new MemoryRandomAccessFile(new Uint8Array(size));
        mediaDownloads.set(id, f);
        return { file: f, uri: `mem://${label}/${id}` };
      },
      deleteFile: async (uri) => {
        mediaDownloads.delete(uri.split("/").pop() ?? "");
      },
    },
    now: () => Date.now() + disappearingClock.offsetMs,
    chunkBytes: 4096,
    chunksPerSegment: 4,
    ackTimeoutMs: 20_000,
    otherJobBusy: () => backupRef.current?.isBusy() ?? false,
  });

  // Phase 3 round 3: encrypted backup file (files in memory; a fast stand-in KDF — the real
  // Argon2id parameters and vectors are covered by the unit tests).
  const backupRef: { current: BackupService | null } = { current: null };
  const backupFiles = new Map<string, MemoryRandomAccessFile>();
  const backupSettings: { value: BackupSettings | null; applied: BackupSettings | null } = { value: null, applied: null };
  const backupStore = new MemoryBackupStore();
  const backupService = new BackupService({
    store: backupStore,
    exportDeps: {
      conversationStore,
      groupStore,
      messageStore,
      reactionStore: stores.reactionStore,
      attachmentStore: stores.attachmentStore,
      groupReceiptStore: stores.groupReceiptStore,
      ownSyncStore,
      disappearingStore,
      openFile: memFile,
      fetchMissingMedia: mediaTransfer
        ? createMissingMediaFetcher({ downloadAttachment: (id) => mediaTransfer!.downloadAttachment(id), attachmentStore: stores.attachmentStore, messageStore: stores.messageStore, getStatus: (id) => attachmentsApi.getStatus(id) })
        : null,
      trustStore: stores.contactTrustStore,
      deviceListStore: stores.deviceListStore,
      alerts: identityAlerts,
      settings: () => backupSettings.value,
    },
    importDeps: {
      conversationStore,
      groupStore,
      messageStore,
      reactionStore: stores.reactionStore,
      attachmentStore: stores.attachmentStore,
      groupReceiptStore: stores.groupReceiptStore,
      ownSyncStore,
      disappearingStore,
      createOutputFile: async (id, _e, size) => {
        const f = new MemoryRandomAccessFile(new Uint8Array(size));
        mediaDownloads.set(id, f);
        return { file: f, uri: `mem://${label}/${id}` };
      },
      deleteFile: async (uri) => {
        mediaDownloads.delete(uri.split("/").pop() ?? "");
      },
      now: () => Date.now() + disappearingClock.offsetMs,
      trustStore: stores.contactTrustStore,
      deviceListStore: stores.deviceListStore,
      alerts: identityAlerts,
      ownUskPublic: async () => (await stores.ownIdentityStore.get())?.uskPublic ?? null,
      membershipSignerKey: () =>
        deviceListSignerKey({
          deviceListStore: stores.deviceListStore,
          refresh: (userId) => peerDirectory.verifiedDevices(userId, { force: true }),
          now: Date.now,
        }),
    },
    // Round 4: backups bound to this (single) test server.
    serverBinding: () => ({ serverId: "e2e-local-server", isDefault: true }),
    ownIdentity: async () => {
      const own = await stores.ownIdentityStore.get();
      return own ? { userId: own.userId, deviceId: own.deviceId } : null;
    },
    confirmPin: async (pin) => {
      if (pin !== historyPin.value) throw new Error("AUTH_FAILED");
    },
    sweep: () => disappearing.sweep(),
    historyBusy: () => historyTransfer.transferBusy(),
    files: {
      createTemp: async (name) => {
        const uri = `backup://${label}/${name}`;
        const f = new MemoryRandomAccessFile(new Uint8Array(0));
        backupFiles.set(uri, f);
        let off = 0;
        return {
          uri,
          sink: {
            write: async (b: Uint8Array) => {
              await f.write(off, b);
              off += b.length;
            },
            close: async () => undefined,
          },
        };
      },
      open: async (uri) => {
        const f = backupFiles.get(uri);
        if (!f) throw new Error(`no backup file ${uri}`);
        return new MemoryRandomAccessFile(f.bytes().slice());
      },
      deleteFile: async (uri) => {
        backupFiles.delete(uri);
      },
    },
    applySettings: (s) => {
      backupSettings.applied = s;
    },
    onRestored: () => {
      disappearing.schedule();
    },
    now: () => Date.now() + disappearingClock.offsetMs,
    app: "gdot-e2e",
    deriveFn: async (pw, salt) => sha256(concatBytes(pw, salt)),
  });
  backupRef.current = backupService;

  return {
    mediaFiles,
    mediaDownloads,
    mediaTransfer,
    historyPin,
    historyStore,
    historyBlobsApi,
    historyTransfer,
    backupFiles,
    backupSettings,
    backupStore,
    backupService,
  };
}
