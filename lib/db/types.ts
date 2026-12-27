export type MessageStatus =
  | "pending"
  | "uploading"
  | "sending"
  | "sent"
  | "delivered"
  | "read"
  | "failed"
  | "waiting_for_group_key"
  | "waiting_for_peer_key"
  | "downloading"
  | "available"
  | "download_failed";
export type MessageDirection = "incoming" | "outgoing";
/** "system": a line such as "X set messages to disappear after 1 day" (round 6). */
export type LocalMessageKind = "text" | "voice" | "video" | "image" | "file" | "system";
/** GC-15: every kind of message that carries an attachment. */
export type LocalMediaKind = "voice" | "video" | "image" | "file";
export function isMediaMessageKind(kind: string | null | undefined): kind is LocalMediaKind {
  return kind === "voice" || kind === "video" || kind === "image" || kind === "file";
}
export type AttachmentTransferState =
  | "pending"
  | "uploading"
  | "ready"
  | "downloading"
  | "available"
  | "failed"
  /** Chat-history import: the media is gone for good (not on the old phone, server copy expired or deleted). */
  | "unavailable";

export interface LocalMessage {
  id: string;
  clientId: string;
  conversationId: string;
  direction: MessageDirection;
  kind: LocalMessageKind;
  plaintext: string;
  ciphertext?: Uint8Array;
  messageType?: 2 | 3 | 4;
  status: MessageStatus;
  senderDeviceId: string;
  senderUserId?: string;
  createdAt: number;
  serverEnvelopeId?: string;
  attachmentId?: string;
  /** Round 8: transport used to deliver this message ("server" default, or "mesh"). */
  deliveryTransport?: "server" | "mesh";
}

export interface LocalAttachment {
  attachmentId: string;
  messageId: string;
  kind: LocalMediaKind;
  mimeType: string;
  /** GC-15: original file name (images / files); shown in the bubble and used when sharing. */
  fileName?: string;
  /**
   * GC-15: small JPEG preview (images / gallery videos). Stored only inside SQLCipher and sent
   * only inside the E2EE descriptor; removed with the row (disappearing messages, sign-out).
   */
  thumbnail?: Uint8Array;
  /**
   * GC-15: the sender confirmed sending a file type whose metadata cannot be removed. Only for
   * kind "file"; a resumed upload honours the same choice.
   */
  metadataUnchecked?: boolean;
  plainSizeBytes: number;
  durationMs?: number;
  width?: number;
  height?: number;
  chunkSize: number;
  chunkCount: number;
  mediaKey: Uint8Array;
  noncePrefix: Uint8Array;
  localUri?: string;
  sourceUri?: string;
  /** Set for group-scoped attachments (Sender Keys send path). */
  groupId?: string;
  /**
   * PERF-10 follow-up: normalized domain of the remote server hosting this blob (from the E2EE
   * media descriptor). Absent/null = our own home server.
   */
  serverDomain?: string | null;
  /** PERF-10 follow-up: capability token for federated download (from the E2EE media descriptor). */
  downloadToken?: string | null;
  /** FEAT-48: scoped anonymous upload token persisted in SQLCipher until upload completes. */
  anonymousUploadToken?: string | null;
  /**
   * Durable local file is packed wire ciphertext (.genc) under gdot-media.
   * Plaintext playback lives only in an ephemeral cache wiped on lock.
   */
  atRestEncrypted?: boolean;
  /** Ephemeral plaintext playback URI; never persisted to SQLCipher. */
  playbackUri?: string;
  /** Native streaming decrypt session registered (no plaintext on disk). */
  nativePlaybackReady?: boolean;
  transferState: AttachmentTransferState;
  uploadedChunks: number[];
  downloadedChunks: number[];
  createdAt: number;
  updatedAt: number;
}

export interface Conversation {
  id: string;
  peerUserId: string;
  peerUsername: string;
  peerDeviceId: string;
  lastMessagePreview: string;
  lastMessageAt: number;
  unreadCount: number;
  /** Round 9: remote peer server domain (null/undefined for local home server). */
  peerServerDomain?: string | null;
  /** FEAT-46 (Option A): explicit per-chat opt-in for identified delivery when peer lacks sealed sender. */
  allowIdentifiedDelivery?: boolean;
}

export interface LocalIdentity {
  userId: string;
  deviceId: string;
  username: string;
  registrationId: number;
  identityKeyPublic: Uint8Array;
  createdAt?: number;
}

export interface RemoteIdentity {
  peerUserId: string;
  peerDeviceId: string;
  identityKeyPublic: Uint8Array;
  safetyNumber: string;
  verified: boolean;
  /** True after a peer identity key change until the user accepts the new key. */
  keyChanged: boolean;
  lastSeenKeyFingerprint: string;
}