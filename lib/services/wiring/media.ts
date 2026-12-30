import { AttachmentsApi } from "@/lib/api/attachments-api";
import type { AttachmentStore } from "@/lib/db/attachment-store";
import type { ConversationStore } from "@/lib/db/conversation-store";
// eslint-disable-next-line import/no-unresolved -- platform file (database.native.ts / database.web.ts), resolved by Metro
import { sqlCipherDatabase } from "@/lib/db/database";
import type { IdentityStore } from "@/lib/db/identity-store";
import type { IMessageStore } from "@/lib/db/message-store";
import type { OutboxStore } from "@/lib/db/outbox-store";
import type { FederationClient } from "@/lib/federation/federation-client";
import { createNativeVaultFileAccess, wipeMediaPlaybackTemp } from "@/lib/media/chunk-file";
import { MediaBlobCacheStore } from "@/lib/media/media-blob-cache";
import { MediaPlaybackVault } from "@/lib/media/media-playback-vault";
import { MediaTransferService } from "@/lib/media/media-transfer";
import type { GroupSenderKeyService } from "@/lib/session/group-sender-key-service";
import type { SyncService } from "@/lib/session/sync-service";
import * as GdotEncryptedMedia from "gdot-encrypted-media";

export function wireMediaVault() {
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

  return {
    mediaBlobCache,
    vaultFiles,
    mediaVault,
  };
}

export function wireMediaTransfer(deps: {
  attachmentsApi: AttachmentsApi;
  messageStore: IMessageStore;
  attachmentStore: AttachmentStore;
  conversationStore: ConversationStore;
  identityStore: IdentityStore;
  outboxStore: OutboxStore;
  mediaBlobCache: MediaBlobCacheStore;
  mediaVault: MediaPlaybackVault;
  syncService: SyncService;
  groupSenderKeyService: GroupSenderKeyService;
  groupStore: { getGroup(id: string): Promise<{ inviteState?: string } | null> };
  mediaTransferRef: { current: MediaTransferService | null };
  getFederationClient: () => FederationClient;
}) {
  const {
    attachmentsApi,
    messageStore,
    attachmentStore,
    conversationStore,
    identityStore,
    outboxStore,
    mediaBlobCache,
    mediaVault,
    syncService,
    groupSenderKeyService,
    groupStore,
    mediaTransferRef,
    getFederationClient,
  } = deps;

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
      isGroupInvitePending: async (groupId) => {
        const group = await groupStore.getGroup(groupId).catch(() => null);
        return !group || group.inviteState === "pending";
      },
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
          downloadFederatedAttachment: (params) => getFederationClient().downloadFederatedAttachment(params),
        },
        getLocalServerDomain: async () => (await getFederationClient().getFederationStatus()).serverDomain || null,
      },
    },
  );
  mediaTransferRef.current = mediaTransfer;
  syncService.setMediaTransfer(mediaTransfer);

  return { mediaTransfer };
}
