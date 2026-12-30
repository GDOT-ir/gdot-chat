import type { Reaction } from "@/components/reactions/types";

export type MessageKind = "text" | "voice" | "video" | "image" | "file" | "story";

export type Message = {
  id: string;
  chatId: string;
  sender: string;
  senderUserId?: string;
  time: string;
  kind: MessageKind;
  text?: string;
  durationMs?: number;
  mediaUri?: string;
  /** Play via native EncryptedVideo/Audio (at-rest .genc). */
  encryptedPlayback?: boolean;
  storyUri?: string;
  isMine?: boolean;
  reactions?: Reaction[];
  serverEnvelopeId?: string;
  /** Round 9 flake fix: the stable client id of the message (same on every device in a group). */
  clientId?: string;
  attachmentId?: string;
  transferState?: string;
  /** GC-15 (image / file): original file name, size in bytes, MIME type, preview, dimensions. */
  fileName?: string;
  sizeBytes?: number;
  mimeType?: string;
  thumbnail?: Uint8Array;
  width?: number;
  height?: number;
  /** Outgoing delivery: pending/uploading/sending/sent/delivered/read/failed (text & media). */
  deliveryStatus?: string;
  /** Round 8: transport used for delivery ("server" | "mesh"). */
  deliveryTransport?: "server" | "mesh";
  /** Round 6: a centred system line (e.g. "X set messages to disappear after 1 day"). */
  system?: boolean;
};
