/**
 * Shared types and constants for MeshRelayService and pure relay modules.
 */
import type { IMeshRelayStore } from "../../db/mesh-relay-store";
import type { IMessageStore } from "../../db/message-store";
import type { LocalMessage } from "../../db/types";
import type { MeshFileIO } from "../mesh-media-transfer";
import {
  MeshEnvelopeFlags,
  type MeshMediaManifest,
  type MeshPeer,
  type MeshSettings,
  type MeshTransport,
  type MeshTransportKind,
  type MeshTransportStatus,
} from "../mesh-types";

export interface MeshRouteEntry {
  /** Conversation ID (1:1 conversationId or groupId). */
  conversationId: string;
  kind: "direct" | "group";
  /** Shared contact or group secret used for hourly rotating routing tags & outer AES-GCM. */
  sharedSecret: Uint8Array;
  /** Optional custom decryptor (e.g. native libsignal 1:1 or Group Sender Key decrypt). */
  decryptInner?: (ciphertext: Uint8Array, meta: MeshInnerTextPayload) => Promise<string>;
}

export interface MeshInnerTextPayload {
  kind: "direct_text" | "group_text";
  conversationId: string;
  clientMessageId: string;
  senderUserId: string;
  senderDeviceId: string;
  /** Base64-encoded libsignal ciphertext (or UTF-8 plaintext when no inner decryptor is set). */
  bodyBase64: string;
  createdAt: number;
}

export interface MeshInnerReceiptPayload {
  kind: "delivery_receipt";
  conversationId: string;
  clientMessageId: string;
  deliveredAt: number;
}

export interface MeshBleSpeedupCheck {
  shouldPrompt: boolean;
  peerId?: string;
  peer?: MeshPeer;
}

export interface MeshDiagnosticsPingResult {
  peerId: string;
  transport: MeshTransportKind;
  sentBytes: number;
  elapsedMs: number;
}

export interface MeshServiceSnapshot {
  settings: MeshSettings;
  active: boolean;
  serverReachable: boolean;
  manualOverrideActive: boolean;
  peers: MeshPeer[];
  transportStatus: MeshTransportStatus;
}

export interface MeshRelayServiceOptions {
  transport: MeshTransport;
  store: IMeshRelayStore;
  messageStore?: Pick<IMessageStore, "getByClientId" | "insert" | "updateStatus">;
  /** Optional tombstone check for disappeared messages so expired items never resurrect over mesh. */
  isTombstoned?: (clientMessageId: string) => Promise<boolean>;
  fileIO?: MeshFileIO;
  /** Destination directory/prefix for incoming streamed media files. */
  incomingMediaDir?: string;
  /** PoW difficulty in leading zero bits (defaults to 12; tests may pass lower for speed). */
  powDifficultyBits?: number;
  /** Max inbound packets accepted from a single peer within rateWindowMs (default 120). */
  maxPacketsPerPeerPerWindow?: number;
  /** Sliding window for per-peer rate limiting in ms (default 10_000). */
  rateWindowMs?: number;
  /** Optional dynamic route resolver in addition to explicitly registered routes. */
  resolveRoutes?: () => Promise<MeshRouteEntry[]>;
  /** Called whenever a new message is delivered over mesh (after clientMessageId dedupe). */
  onIncomingMessage?: (message: LocalMessage) => void;
  /** Called whenever an incoming media transfer completes and passes SHA-256 verification. */
  onIncomingMediaComplete?: (info: {
    transferId: string;
    destUri: string;
    manifest: MeshMediaManifest;
  }) => void;
  /** Clock seam for deterministic tests. */
  nowMs?: () => number;
}

export const MEDIA_FLAGS_MASK =
  MeshEnvelopeFlags.MEDIA_MANIFEST |
  MeshEnvelopeFlags.MEDIA_CHUNK |
  MeshEnvelopeFlags.MEDIA_ACK;
