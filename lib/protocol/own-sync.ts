/**
 * Phase 3 round 1 — own-device sync payloads (end-to-end encrypted; the server sees none of this).
 *
 * Two message types travel ONLY between devices of the same account, over the 1:1 Signal channel:
 *
 *  - sync_sent  ("sent transcript"): a copy of a 1:1 message, media descriptor or reaction we sent
 *               to a contact, plus who it went to and when. Our other devices store it as OUTGOING.
 *               { v: 1, t: "sync_sent", to: <peer user id>, ts: <ms>, inner: <exact payload string> }
 *  - sync_read  ("I read these"): messages read on one device, with the real read time of each.
 *               { v: 1, t: "sync_read", items: [{ c, g?, s?, m, a }], p?: <padding> }
 *               c = peer user id (1:1) or group id (g: true), s = original sender user id,
 *               m = clientMessageId, a = read time (ms).
 *
 * Receivers accept them only from an ACTIVE own device in the verified device list on the direct
 * channel (see InboundEnvelopeProcessor); anything else is consumed and dropped. Group messages need
 * no transcript: the relay already fans group envelopes out to our other devices.
 */
import { parseSignalPlaintext } from "./payload";

export const SYNC_SENT_TYPE = "sync_sent";
export const SYNC_READ_TYPE = "sync_read";

/** Most read items in one sync_read message (keeps the padded envelope far below the 64 KiB relay cap). */
export const MAX_READ_SYNC_ITEMS = 64;
/** sync_read messages are padded up to one of these sizes (bytes of JSON) so the item count does not leak. */
export const READ_SYNC_PAD_BUCKETS = [512, 2048, 16384] as const;
/** Largest inner payload a transcript may carry (a text of 10 000 chars or a media descriptor with a 12 KiB preview fit). */
export const MAX_TRANSCRIPT_INNER_CHARS = 48 * 1024;
const MAX_ID = 128;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type SentTranscript = { v: 1; t: typeof SYNC_SENT_TYPE; to: string; ts: number; inner: string };
export type ReadSyncItem = {
  /** 1:1: the contact's user id; group: the group id. */
  c: string;
  /** true for a group message. */
  g?: boolean;
  /** Original sender's user id (when known). */
  s?: string;
  /** The message's clientMessageId (the same on every device). */
  m: string;
  /** Real read time (ms since epoch). */
  a: number;
};
export type ReadSync = { v: 1; t: typeof SYNC_READ_TYPE; items: ReadSyncItem[] };

export type ParsedOwnSync =
  | { kind: "sent"; payload: SentTranscript }
  | { kind: "read"; payload: ReadSync };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isTime(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0;
}

function isId(v: unknown): v is string {
  return typeof v === "string" && v.length >= 8 && v.length <= MAX_ID;
}

export function isUuid(v: unknown): v is string {
  return typeof v === "string" && UUID_RE.test(v);
}

/** Quick check: does this plaintext claim to be an own-device sync message (valid or not)? */
export function isOwnSyncPlaintext(plaintext: string): boolean {
  const s = plaintext.trimStart();
  if (!s.startsWith("{") || !s.includes("sync_")) return false;
  try {
    const raw = JSON.parse(s) as unknown;
    return isRecord(raw) && (raw.t === SYNC_SENT_TYPE || raw.t === SYNC_READ_TYPE);
  } catch {
    return false;
  }
}

/**
 * Which payloads get a transcript for our own devices: user content only (text — structured or
 * legacy raw text —, media, reactions). Receipts never go to our own devices; timers keep their
 * own format (they already name the chat); any other JSON control traffic gets no own copy.
 */
export function ownCopyKind(plaintext: string): "transcript" | "as_is" | "none" {
  const parsed = parseSignalPlaintext(plaintext);
  if (parsed.kind === "text" || parsed.kind === "media" || parsed.kind === "reaction") return "transcript";
  if (parsed.kind === "timer") return "as_is";
  if (parsed.kind === "legacy-text") return plaintext.trimStart().startsWith("{") ? "none" : "transcript";
  return "none";
}

export function serializeSentTranscript(input: { to: string; ts: number; inner: string }): string {
  const payload: SentTranscript = { v: 1, t: SYNC_SENT_TYPE, to: input.to, ts: input.ts, inner: input.inner };
  return JSON.stringify(payload);
}

/** Pads with a "p" field so the JSON length lands exactly on a bucket (or stays as is above the last one). */
export function padToBucket(json: string): string {
  const base = json.length;
  const bucket = READ_SYNC_PAD_BUCKETS.find((b) => b >= base + 8);
  if (!bucket) return json;
  // {...} → {...,"p":"000"} : the field costs 7 chars plus the filler.
  const filler = bucket - base - 7;
  if (filler < 0) return json;
  return json.slice(0, -1) + ',"p":"' + "0".repeat(filler) + '"}';
}

export function serializeReadSync(items: ReadSyncItem[]): string {
  if (items.length === 0 || items.length > MAX_READ_SYNC_ITEMS) {
    throw new Error("sync_read needs 1.." + MAX_READ_SYNC_ITEMS + " items");
  }
  const clean = items.map((i) => {
    const o: ReadSyncItem = { c: i.c, m: i.m, a: i.a };
    if (i.g) o.g = true;
    if (i.s) o.s = i.s;
    return o;
  });
  return padToBucket(JSON.stringify({ v: 1, t: SYNC_READ_TYPE, items: clean }));
}

function parseReadItem(raw: unknown): ReadSyncItem | null {
  if (!isRecord(raw)) return null;
  if (!isId(raw.c) || !isId(raw.m) || !isTime(raw.a)) return null;
  const out: ReadSyncItem = { c: raw.c, m: raw.m, a: raw.a };
  if (raw.g === true) out.g = true;
  else if (raw.g !== undefined && raw.g !== false) return null;
  if (raw.s !== undefined) {
    if (!isId(raw.s)) return null;
    out.s = raw.s;
  }
  return out;
}

/** Strict parser: anything malformed is null (the caller drops it). */
export function parseOwnSync(plaintext: string): ParsedOwnSync | null {
  let raw: unknown;
  try {
    raw = JSON.parse(plaintext.trim());
  } catch {
    return null;
  }
  if (!isRecord(raw) || raw.v !== 1) return null;
  if (raw.t === SYNC_SENT_TYPE) {
    if (!isUuid(raw.to) || !isTime(raw.ts)) return null;
    if (typeof raw.inner !== "string" || raw.inner.length === 0 || raw.inner.length > MAX_TRANSCRIPT_INNER_CHARS) return null;
    // A transcript never wraps another sync message, a receipt or control traffic.
    if (isOwnSyncPlaintext(raw.inner) || ownCopyKind(raw.inner) !== "transcript") return null;
    return { kind: "sent", payload: { v: 1, t: SYNC_SENT_TYPE, to: raw.to, ts: raw.ts, inner: raw.inner } };
  }
  if (raw.t === SYNC_READ_TYPE) {
    if (!Array.isArray(raw.items) || raw.items.length === 0 || raw.items.length > MAX_READ_SYNC_ITEMS) return null;
    const items: ReadSyncItem[] = [];
    for (const it of raw.items) {
      const p = parseReadItem(it);
      if (!p) return null;
      items.push(p);
    }
    if (raw.p !== undefined && (typeof raw.p !== "string" || !/^0*$/.test(raw.p))) return null;
    return { kind: "read", payload: { v: 1, t: SYNC_READ_TYPE, items } };
  }
  return null;
}

/** Clock-skew guard (ms): a sync time may be at most this far from the relay's envelope time. */
export const OWN_SYNC_SKEW_MS = 5 * 60 * 1000;

/** The time a transcript's message was sent: the stated one, kept within skew of the envelope and never in the future. */
export function clampSentAt(statedMs: number, envelopeMs: number, nowMs: number): number {
  const lo = envelopeMs - OWN_SYNC_SKEW_MS;
  const hi = Math.min(nowMs, envelopeMs + OWN_SYNC_SKEW_MS);
  if (hi < lo) return Math.min(nowMs, envelopeMs);
  return Math.min(hi, Math.max(lo, statedMs));
}

/** A read time: never before the message was created, never in the future. */
export function clampReadAt(statedMs: number, createdAtMs: number, nowMs: number): number {
  return Math.max(createdAtMs, Math.min(statedMs, nowMs));
}
