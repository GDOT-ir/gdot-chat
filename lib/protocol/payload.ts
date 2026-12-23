import { bytesToBase64Url, base64UrlToBytes } from "@/lib/crypto/encoding";
import { normalizeServerDomain } from "@/lib/federation/handle-parser";

export const SIGNAL_PAYLOAD_VERSION = 1;
export const MEDIA_ALGORITHM = "A256GCM-CHUNKED-V1";
export const MEDIA_GCM_TAG_BYTES = 16;
export const MEDIA_NONCE_PREFIX_BYTES = 8;
export const MEDIA_KEY_BYTES = 32;
export const DEFAULT_MEDIA_CHUNK_SIZE = 4 * 1024 * 1024;
export const MAX_ATTACHMENT_BYTES = 1024 * 1024 * 1024;

export type SignalPayloadType =
  | "text"
  | "media"
  | "reaction"
  | "receipt"
  | "group_control"
  | "timer";
export type MediaKind = "voice" | "video" | "image" | "file";
export const MEDIA_KINDS: readonly MediaKind[] = ["voice", "video", "image", "file"];

/**
 * GC-15: an image's tiny preview travels inside the end-to-end encrypted descriptor (never on the
 * server, never as a separate upload). Decoded size cap; the relay caps the whole envelope at 64 KiB.
 */
export const MAX_THUMBNAIL_BYTES = 12 * 1024;
/** Longest file name kept from the sender (characters). */
export const MAX_FILE_NAME_CHARS = 200;
export type ReactionOp = "add" | "remove";

/**
 * Key-transparency gossip (Phase 1 step 5): the sender's last trusted signed tree head.
 * Optional and ignored by older clients. s = treeSize, r = root, t = issuedAt (ms), g = signature
 * (base64url). See lib/identity/kt-verifier.ts.
 */
export interface KtGossipHead {
  s: number;
  r: string;
  t: number;
  g: string;
  /** Round 6 Part 6b: optional bundled witness cosignatures. */
  w?: { i: string; t: number; g: string }[];
}

/**
 * Phase 2 round 6: disappearing-message timer stated by the sender (seconds). Inside the
 * ciphertext, so the server never sees it; each receiver acts on the value in the message.
 */
export interface MessageExpiry {
  ttlSec: number;
}

/** Longest timer (4 weeks), also the cap for messages that are never displayed. */
export const MAX_EXPIRY_TTL_SEC = 28 * 24 * 3600;

export interface TextPayload {
  v: 1;
  t: "text";
  text: string;
  exp?: MessageExpiry;
  /** Stable sender client id for dedupe + delivery receipts. */
  clientMessageId?: string;
  kt?: KtGossipHead;
  /** Round 6: sender 16-byte delivery access key (base64), shared inside E2EE. */
  dk?: string;
  /** Round 6: group 16-byte delivery access key (base64), shared inside E2EE. */
  gdk?: string;
}

export interface MediaPayload {
  v: 1;
  t: "media";
  kind: MediaKind;
  attachmentId: string;
  algorithm: typeof MEDIA_ALGORITHM;
  size: number;
  chunkSize: number;
  chunkCount: number;
  mimeType: string;
  durationMs?: number;
  width?: number;
  height?: number;
  /** GC-15: the original file name (images / files), sanitized by {@link sanitizeFileName}. */
  fileName?: string;
  caption?: string;
  /** GC-15: base64url JPEG preview (≤ {@link MAX_THUMBNAIL_BYTES} bytes) for images and videos. */
  thumb?: string;
  key: string;
  noncePrefix: string;
  /** Stable sender client id for dedupe after session-reset resend. */
  clientMessageId?: string;
  kt?: KtGossipHead;
  exp?: MessageExpiry;
  /**
   * PERF-10 follow-up: normalized domain of the sender's server that stores the encrypted blob.
   * Optional; absent in older descriptors (= recipient's own server).
   */
  serverDomain?: string;
  /** PERF-10 follow-up: capability token for federated download through the recipient's home server. */
  downloadToken?: string;
}

export interface ReactionPayload {
  v: 1;
  t: "reaction";
  op: ReactionOp;
  /** Stable cross-device id of the reacted message (server envelope id). */
  targetServerEnvelopeId: string;
  /**
   * Round 9 flake fix: the sender's stable client id of the reacted message. In a group every
   * recipient device gets its own server envelope id, so this is what identifies the message
   * on every device. Optional: older apps do not send it.
   */
  targetClientMessageId?: string;
  emoji: string;
  exp?: MessageExpiry;
}

export interface ReceiptPayload {
  v: 1;
  t: "receipt";
  /** delivered (default) or read */
  kind?: "delivered" | "read";
  /** Sender client message ids that were successfully decrypted / read. */
  messageIds: string[];
  /** When set, receipt is about a group message (still sent pairwise E2EE). */
  groupId?: string;
}

export type GroupControlEvent = "added" | "removed" | "left" | "renamed";

export interface GroupControlPayload {
  v: 1;
  t: "group_control";
  event: GroupControlEvent;
  actorUserId: string;
  subjectUserId?: string;
  /** Opaque/display name for renamed */
  name?: string;
}

/**
 * Phase 2 round 6: a conversation's disappearing timer changed (0 = off). `rev` grows per
 * conversation; ties are broken by the changing device id (`dev`); the highest wins. 1:1: sent
 * to the contact's devices and our other devices (`peerUserId` tells our own devices which chat);
 * groups: sent through the group's sender-key channel (`groupId`), admins only.
 */
export interface TimerPayload {
  v: 1;
  t: "timer";
  ttlSec: number;
  rev: number;
  dev: string;
  peerUserId?: string;
  groupId?: string;
}

export type TypedSignalPayload =
  | TextPayload
  | MediaPayload
  | ReactionPayload
  | ReceiptPayload
  | GroupControlPayload
  | TimerPayload;

export type ParsedSignalPlaintext =
  | { kind: "legacy-text"; text: string }
  | { kind: "text"; payload: TextPayload }
  | { kind: "media"; payload: MediaPayload }
  | { kind: "reaction"; payload: ReactionPayload }
  | { kind: "receipt"; payload: ReceiptPayload }
  | { kind: "group_control"; payload: GroupControlPayload }
  | { kind: "timer"; payload: TimerPayload };

export function serializeTextPayload(
  text: string,
  clientMessageId?: string,
  kt?: KtGossipHead,
): string {
  const payload: TextPayload = { v: 1, t: "text", text };
  if (clientMessageId) payload.clientMessageId = clientMessageId;
  if (kt) payload.kt = kt;
  return JSON.stringify(payload);
}

const MAX_KT_FIELD = 128;

/** Strict shape check; a malformed `kt` field is dropped (never breaks the message). */
export function parseKtGossip(raw: unknown): KtGossipHead | undefined {
  if (!isRecord(raw)) return undefined;
  const { s, r, t, g } = raw;
  if (typeof s !== "number" || !Number.isSafeInteger(s) || s < 0) return undefined;
  if (typeof t !== "number" || !Number.isSafeInteger(t) || t < 0) return undefined;
  if (typeof r !== "string" || r.length === 0 || r.length > MAX_KT_FIELD) return undefined;
  if (typeof g !== "string" || g.length === 0 || g.length > MAX_KT_FIELD) return undefined;
  let w: { i: string; t: number; g: string }[] | undefined;
  if (Array.isArray(raw.w) && raw.w.length > 0) {
    const parsed: { i: string; t: number; g: string }[] = [];
    for (const item of raw.w.slice(0, 16)) {
      if (isRecord(item) && typeof item.i === "string" && item.i.length > 0 && item.i.length <= MAX_KT_FIELD && typeof item.t === "number" && Number.isSafeInteger(item.t) && item.t >= 0 && typeof item.g === "string" && item.g.length > 0 && item.g.length <= MAX_KT_FIELD) {
        parsed.push({ i: item.i, t: item.t, g: item.g });
      }
    }
    if (parsed.length > 0) w = parsed;
  }
  return w ? { s, r, t, g, w } : { s, r, t, g };
}

export function serializeReceiptPayload(
  messageIds: string[],
  opts?: { kind?: "delivered" | "read"; groupId?: string },
): string {
  const payload: ReceiptPayload = {
    v: 1,
    t: "receipt",
    messageIds: [...messageIds],
  };
  if (opts?.kind) payload.kind = opts.kind;
  if (opts?.groupId) payload.groupId = opts.groupId;
  return JSON.stringify(payload);
}

export function serializeGroupControlPayload(
  input: Omit<GroupControlPayload, "v" | "t">,
): string {
  const payload: GroupControlPayload = {
    v: 1,
    t: "group_control",
    event: input.event,
    actorUserId: input.actorUserId,
  };
  if (input.subjectUserId) payload.subjectUserId = input.subjectUserId;
  if (input.name) payload.name = input.name;
  return JSON.stringify(payload);
}

export function serializeMediaPayload(payload: MediaPayload): string {
  return JSON.stringify(payload);
}

export function serializeReactionPayload(input: {
  op: ReactionOp;
  targetServerEnvelopeId: string;
  targetClientMessageId?: string;
  emoji: string;
}): string {
  const payload: ReactionPayload = {
    v: 1,
    t: "reaction",
    op: input.op,
    targetServerEnvelopeId: input.targetServerEnvelopeId,
    emoji: input.emoji,
  };
  if (input.targetClientMessageId) payload.targetClientMessageId = input.targetClientMessageId;
  return JSON.stringify(payload);
}

export function parseSignalPlaintext(plaintext: string): ParsedSignalPlaintext {
  const trimmed = plaintext.trim();
  if (!trimmed.startsWith("{")) {
    return { kind: "legacy-text", text: plaintext };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch {
    return { kind: "legacy-text", text: plaintext };
  }
  if (!isRecord(raw) || raw.v !== 1) {
    return { kind: "legacy-text", text: plaintext };
  }
  if (raw.t === "text" && typeof raw.text === "string") {
    const textPayload: TextPayload = { v: 1, t: "text", text: raw.text };
    if (typeof raw.clientMessageId === "string" && raw.clientMessageId.length > 0) {
      textPayload.clientMessageId = raw.clientMessageId;
    }
    const kt = parseKtGossip(raw.kt);
    if (kt) textPayload.kt = kt;
    const exp = parseExpiry(raw.exp);
    if (exp) textPayload.exp = exp;
    return { kind: "text", payload: textPayload };
  }
  if (raw.t === "media") {
    const media = parseMediaPayload(raw);
    if (media) return { kind: "media", payload: media };
  }
  if (raw.t === "reaction") {
    const reaction = parseReactionPayload(raw);
    if (reaction) return { kind: "reaction", payload: reaction };
  }
  if (raw.t === "receipt") {
    const receipt = parseReceiptPayload(raw);
    if (receipt) return { kind: "receipt", payload: receipt };
  }
  if (raw.t === "group_control") {
    const control = parseGroupControlPayload(raw);
    if (control) return { kind: "group_control", payload: control };
  }
  if (raw.t === "timer") {
    const timer = parseTimerPayload(raw);
    if (timer) return { kind: "timer", payload: timer };
  }
  return { kind: "legacy-text", text: plaintext };
}

export function parseMediaPayload(raw: Record<string, unknown>): MediaPayload | null {
  if (raw.t !== "media" || raw.v !== 1) return null;
  if (!MEDIA_KINDS.includes(raw.kind as MediaKind)) return null;
  if (raw.algorithm !== MEDIA_ALGORITHM) return null;
  if (typeof raw.attachmentId !== "string" || raw.attachmentId.length < 8) return null;
  if (!isPositiveInt(raw.size) || raw.size > MAX_ATTACHMENT_BYTES) return null;
  if (!isPositiveInt(raw.chunkSize) || raw.chunkSize > MAX_ATTACHMENT_BYTES) return null;
  if (!isPositiveInt(raw.chunkCount) || raw.chunkCount > 1_000_000) return null;
  if (typeof raw.mimeType !== "string" || raw.mimeType.length === 0) return null;
  if (typeof raw.key !== "string" || typeof raw.noncePrefix !== "string") return null;

  const expectedChunks = Math.ceil(raw.size / raw.chunkSize);
  if (raw.chunkCount !== expectedChunks) return null;

  let key: Uint8Array;
  let noncePrefix: Uint8Array;
  try {
    key = base64UrlToBytes(raw.key);
    noncePrefix = base64UrlToBytes(raw.noncePrefix);
  } catch {
    return null;
  }
  if (key.length !== MEDIA_KEY_BYTES) return null;
  if (noncePrefix.length !== MEDIA_NONCE_PREFIX_BYTES) return null;

  const payload: MediaPayload = {
    v: 1,
    t: "media",
    kind: raw.kind as MediaKind,
    attachmentId: raw.attachmentId,
    algorithm: MEDIA_ALGORITHM,
    size: raw.size,
    chunkSize: raw.chunkSize,
    chunkCount: raw.chunkCount,
    mimeType: raw.mimeType,
    key: raw.key,
    noncePrefix: raw.noncePrefix,
  };
  if (isOptionalInt(raw.durationMs)) payload.durationMs = raw.durationMs;
  if (isOptionalInt(raw.width)) payload.width = raw.width;
  if (isOptionalInt(raw.height)) payload.height = raw.height;
  if (typeof raw.fileName === "string") {
    const name = sanitizeFileName(raw.fileName);
    if (name) payload.fileName = name;
  }
  if (typeof raw.thumb === "string" && isValidThumbnail(raw.thumb)) payload.thumb = raw.thumb;
  if (typeof raw.caption === "string") payload.caption = raw.caption;
  if (typeof raw.clientMessageId === "string" && raw.clientMessageId.length > 0) {
    payload.clientMessageId = raw.clientMessageId;
  }
  const kt = parseKtGossip(raw.kt);
  if (kt) payload.kt = kt;
  const exp = parseExpiry(raw.exp);
  if (exp) payload.exp = exp;
  // Federation hints are optional: invalid values are ignored (treated as a local attachment)
  // rather than rejecting the whole media message.
  if (typeof raw.serverDomain === "string" && typeof raw.downloadToken === "string") {
    const domain = normalizeServerDomain(raw.serverDomain);
    const token = raw.downloadToken.trim();
    if (domain && token.length > 0 && token.length <= 128 && /^[A-Za-z0-9_-]+$/.test(token)) {
      payload.serverDomain = domain;
      payload.downloadToken = token;
    }
  }
  return payload;
}

export function parseReactionPayload(
  raw: Record<string, unknown>,
): ReactionPayload | null {
  if (raw.t !== "reaction" || raw.v !== 1) return null;
  if (raw.op !== "add" && raw.op !== "remove") return null;
  if (
    typeof raw.targetServerEnvelopeId !== "string" ||
    raw.targetServerEnvelopeId.length < 8
  ) {
    return null;
  }
  if (typeof raw.emoji !== "string" || raw.emoji.length === 0 || raw.emoji.length > 32) {
    return null;
  }
  const out: ReactionPayload = {
    v: 1,
    t: "reaction",
    op: raw.op,
    targetServerEnvelopeId: raw.targetServerEnvelopeId,
    emoji: raw.emoji,
  };
  if (typeof raw.targetClientMessageId === "string" && raw.targetClientMessageId.length > 0 && raw.targetClientMessageId.length <= 128) {
    out.targetClientMessageId = raw.targetClientMessageId;
  }
  const exp = parseExpiry(raw.exp);
  if (exp) out.exp = exp;
  return out;
}

/** Strict: a whole number of seconds in 1 … 4 weeks; anything else is ignored (no timer). */
export function parseExpiry(raw: unknown): MessageExpiry | undefined {
  if (!isRecord(raw)) return undefined;
  const ttl = raw.ttlSec;
  if (typeof ttl !== "number" || !Number.isSafeInteger(ttl) || ttl <= 0 || ttl > MAX_EXPIRY_TTL_SEC) return undefined;
  return { ttlSec: ttl };
}

const MAX_TIMER_ID = 128;

export function parseTimerPayload(raw: Record<string, unknown>): TimerPayload | null {
  if (raw.t !== "timer" || raw.v !== 1) return null;
  const { ttlSec, rev, dev } = raw;
  if (typeof ttlSec !== "number" || !Number.isSafeInteger(ttlSec) || ttlSec < 0 || ttlSec > MAX_EXPIRY_TTL_SEC) return null;
  if (typeof rev !== "number" || !Number.isSafeInteger(rev) || rev < 1) return null;
  if (typeof dev !== "string" || dev.length === 0 || dev.length > MAX_TIMER_ID) return null;
  const out: TimerPayload = { v: 1, t: "timer", ttlSec, rev, dev };
  if (typeof raw.peerUserId === "string" && raw.peerUserId.length > 0 && raw.peerUserId.length <= MAX_TIMER_ID) out.peerUserId = raw.peerUserId;
  if (typeof raw.groupId === "string" && raw.groupId.length > 0 && raw.groupId.length <= MAX_TIMER_ID) out.groupId = raw.groupId;
  if (out.peerUserId && out.groupId) return null;
  return out;
}

export function serializeTimerPayload(input: Omit<TimerPayload, "v" | "t">): string {
  const payload: TimerPayload = { v: 1, t: "timer", ttlSec: input.ttlSec, rev: input.rev, dev: input.dev };
  if (input.peerUserId) payload.peerUserId = input.peerUserId;
  if (input.groupId) payload.groupId = input.groupId;
  return JSON.stringify(payload);
}

/**
 * Stamp the sender's timer into an outgoing text / media / reaction plaintext (round 6). Raw
 * (legacy) text becomes a v1 text payload. Other payloads and ttl 0 are returned unchanged.
 */
export function withExpiry(plaintext: string, ttlSec: number): string {
  if (!Number.isSafeInteger(ttlSec) || ttlSec <= 0) return plaintext;
  const ttl = Math.min(ttlSec, MAX_EXPIRY_TTL_SEC);
  const parsed = parseSignalPlaintext(plaintext);
  if (parsed.kind === "legacy-text") {
    const p: TextPayload = { v: 1, t: "text", text: parsed.text, exp: { ttlSec: ttl } };
    return JSON.stringify(p);
  }
  if (parsed.kind === "text" || parsed.kind === "media" || parsed.kind === "reaction") {
    return JSON.stringify({ ...JSON.parse(plaintext.trim()), exp: { ttlSec: ttl } });
  }
  return plaintext;
}

/** The sender's timer of a text / media / reaction payload (0 when none). */
export function expiryOf(parsed: ParsedSignalPlaintext): number {
  if (parsed.kind === "text" || parsed.kind === "media" || parsed.kind === "reaction") {
    return parsed.payload.exp?.ttlSec ?? 0;
  }
  return 0;
}

export function parseReceiptPayload(
  raw: Record<string, unknown>,
): ReceiptPayload | null {
  if (raw.t !== "receipt" || raw.v !== 1) return null;
  if (!Array.isArray(raw.messageIds) || raw.messageIds.length === 0) return null;
  if (raw.messageIds.length > 100) return null;
  const messageIds: string[] = [];
  for (const id of raw.messageIds) {
    if (typeof id !== "string" || id.length < 8 || id.length > 128) return null;
    messageIds.push(id);
  }
  const out: ReceiptPayload = { v: 1, t: "receipt", messageIds };
  if (raw.kind === "delivered" || raw.kind === "read") out.kind = raw.kind;
  if (typeof raw.groupId === "string") out.groupId = raw.groupId;
  return out;
}

export function parseGroupControlPayload(
  raw: Record<string, unknown>,
): GroupControlPayload | null {
  if (raw.t !== "group_control" || raw.v !== 1) return null;
  if (typeof raw.actorUserId !== "string") return null;
  const event = raw.event;
  if (
    event !== "added" &&
    event !== "removed" &&
    event !== "left" &&
    event !== "renamed"
  ) {
    return null;
  }
  const out: GroupControlPayload = {
    v: 1,
    t: "group_control",
    event,
    actorUserId: raw.actorUserId,
  };
  if (typeof raw.subjectUserId === "string") out.subjectUserId = raw.subjectUserId;
  if (typeof raw.name === "string") out.name = raw.name;
  return out;
}

export function mediaPreviewLabel(kind: MediaKind): string {
  switch (kind) {
    case "voice":
      return "Voice message";
    case "image":
      return "Photo";
    case "file":
      return "File";
    default:
      return "Video message";
  }
}

/**
 * GC-15: a file name that is safe to show and to use as the last path segment of a temp file:
 * no directories, no control / reserved characters, no leading dots, at most
 * {@link MAX_FILE_NAME_CHARS} characters (the extension is kept when shortening). Returns "" when
 * nothing usable is left.
 */
export function sanitizeFileName(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? "";
  // eslint-disable-next-line no-control-regex -- stripping control characters is the point
  let name = base.replace(/[\u0000-\u001f\u007f<>:"|?*\u202a-\u202e\u2066-\u2069]/g, "").trim();
  name = name.replace(/^\.+/, "").trim();
  if (name.length > MAX_FILE_NAME_CHARS) {
    const dot = name.lastIndexOf(".");
    const ext = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : "";
    name = name.slice(0, MAX_FILE_NAME_CHARS - ext.length) + ext;
  }
  return name;
}

function isValidThumbnail(value: string): boolean {
  if (value.length === 0 || value.length > Math.ceil((MAX_THUMBNAIL_BYTES * 4) / 3) + 4) return false;
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return false;
  try {
    const bytes = base64UrlToBytes(value);
    return bytes.length > 0 && bytes.length <= MAX_THUMBNAIL_BYTES;
  } catch {
    return false;
  }
}

export function encodeMediaKey(key: Uint8Array): string {
  return bytesToBase64Url(key);
}

export function encodeNoncePrefix(noncePrefix: Uint8Array): string {
  return bytesToBase64Url(noncePrefix);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isOptionalInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}
