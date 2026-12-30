import type { Reaction } from "@/components/reactions/types";
import { formatConversationTime } from "@/lib/chat/format-conversation-time";
import { isMediaMessageKind, type LocalAttachment, type LocalMessage } from "@/lib/db/types";
import type { Message } from "@/lib/chat/types";

export function localMessageToUi(
  m: LocalMessage,
  peerDisplayName: string,
  reactions: Reaction[] = [],
  attachment?: LocalAttachment | null,
): Message {
  const isMine = m.direction === "outgoing";
  const kind = isMediaMessageKind(m.kind) ? m.kind : "text";
  const isAttachment = kind === "image" || kind === "file";
  // Phase 3 round 1: media we sent from ANOTHER own device arrives like received media (pending →
  // downloading → available); until it is available it has no playable local file here.
  const syncedOwnNotReady =
    isMine &&
    !!attachment &&
    (attachment.transferState === "pending" ||
      attachment.transferState === "downloading" ||
      (attachment.transferState === "failed" &&
        (!attachment.localUri || attachment.localUri.endsWith(".genc"))));
  const usable = (a: LocalAttachment) =>
    !syncedOwnNotReady && (m.direction === "outgoing" || a.transferState === "available");
  return {
    id: m.id,
    chatId: m.conversationId,
    sender: isMine ? "me" : peerDisplayName,
    senderUserId: (m as { senderUserId?: string }).senderUserId,
    time: formatConversationTime(m.createdAt),
    kind,
    text: kind === "text" ? m.plaintext : undefined,
    durationMs: attachment?.durationMs,
    mediaUri: (() => {
      if (!attachment) return undefined;
      if (!usable(attachment)) {
        return undefined;
      }
      // At-rest ciphertext plays via native EncryptedVideo/Audio — never hand .genc to AV players.
      if (attachment.atRestEncrypted || attachment.nativePlaybackReady) return undefined;
      if (attachment.localUri?.endsWith(".genc")) return undefined;
      return attachment.localUri ?? undefined;
    })(),
    encryptedPlayback: (() => {
      if (!attachment) return false;
      if (!usable(attachment)) {
        return false;
      }
      return !!(
        attachment.nativePlaybackReady ||
        attachment.atRestEncrypted ||
        attachment.localUri?.endsWith(".genc")
      );
    })(),
    isMine,
    reactions,
    serverEnvelopeId: m.serverEnvelopeId,
    clientId: m.clientId,
    attachmentId: m.attachmentId,
    transferState: attachment?.transferState ?? m.status,
    deliveryStatus: isMine && m.kind !== "system" ? m.status : undefined,
    deliveryTransport: m.deliveryTransport,
    ...(m.kind === "system" ? { system: true } : {}),
    ...(isAttachment && attachment
      ? {
          fileName: attachment.fileName,
          sizeBytes: attachment.plainSizeBytes,
          mimeType: attachment.mimeType,
          thumbnail: attachment.thumbnail,
          width: attachment.width,
          height: attachment.height,
        }
      : {}),
  };
}