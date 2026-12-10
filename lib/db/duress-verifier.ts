/**
 * Phase 2 round 4 (D5 = A): the duress PIN verifier.
 *
 * A duress PIN is checked with the SAME Argon2id pass as the real PIN (same pin salt and
 * settings as the local key envelope), so one attempt costs one KDF whatever PIN is typed:
 *
 *   P   = Argon2id(PIN, envelope.pinSalt)            (computed once per attempt)
 *   tag = HKDF-SHA256(ikm = H ‖ P, salt = duressSalt, info = "gdot/duress/v1", 32 bytes)
 *
 * H is the hardware-held secret of the envelope, so guessing the duress PIN offline needs this
 * phone's hardware too. A record ALWAYS exists once the app PIN is set: without a duress PIN it
 * holds a random salt and a random tag of the same sizes, so the stored bytes do not reveal
 * whether one is set — not even to the app itself (Settings cannot show "on/off").
 * Tags are compared in constant time; the caller also always runs the real-PIN check.
 */
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";

import { AppAuthError } from "@/lib/auth/app-auth-error";
import { base64ToBytes, bytesToBase64, textToBytes } from "@/lib/crypto/encoding";

export const DURESS_RECORD_VERSION = 1;
export const DURESS_INFO = "gdot/duress/v1";
export const DURESS_SALT_BYTES = 16;
export const DURESS_TAG_BYTES = 32;

export type DuressRecord = {
  v: typeof DURESS_RECORD_VERSION;
  saltB64: string;
  tagB64: string;
};

function random(n: number): Uint8Array {
  const out = new Uint8Array(n);
  if (typeof globalThis.crypto?.getRandomValues !== "function") {
    throw new AppAuthError("UNKNOWN", "Secure random source is unavailable");
  }
  globalThis.crypto.getRandomValues(out);
  return out;
}

/** Equal-length byte compare whose time does not depend on where the bytes differ. */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  // Lengths are public (fixed record sizes); only the content is compared in constant time.
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ (b[i] ?? 0);
  return diff === 0;
}

export function duressTag(h: Uint8Array, p: Uint8Array, salt: Uint8Array): Uint8Array {
  const ikm = new Uint8Array(h.length + p.length);
  ikm.set(h, 0);
  ikm.set(p, h.length);
  try {
    return hkdf(sha256, ikm, salt, textToBytes(DURESS_INFO), DURESS_TAG_BYTES);
  } finally {
    ikm.fill(0);
  }
}

/** The "no duress PIN" record: random salt + random tag, same sizes as a real one. */
export function dummyDuressRecord(): DuressRecord {
  return { v: DURESS_RECORD_VERSION, saltB64: bytesToBase64(random(DURESS_SALT_BYTES)), tagB64: bytesToBase64(random(DURESS_TAG_BYTES)) };
}

/** A real record for the duress PIN's P (derived with the envelope's pin salt and settings). */
export function makeDuressRecord(h: Uint8Array, duressP: Uint8Array): DuressRecord {
  const salt = random(DURESS_SALT_BYTES);
  const tag = duressTag(h, duressP, salt);
  try {
    return { v: DURESS_RECORD_VERSION, saltB64: bytesToBase64(salt), tagB64: bytesToBase64(tag) };
  } finally {
    tag.fill(0);
  }
}

/** Always computes the tag and compares in constant time (also for a dummy record). */
export function matchesDuress(record: DuressRecord, h: Uint8Array, p: Uint8Array): boolean {
  const tag = duressTag(h, p, base64ToBytes(record.saltB64));
  try {
    return constantTimeEqual(tag, base64ToBytes(record.tagB64));
  } finally {
    tag.fill(0);
  }
}

export function serializeDuressRecord(r: DuressRecord): string {
  return JSON.stringify({ v: r.v, saltB64: r.saltB64, tagB64: r.tagB64 });
}

/** null for a missing or malformed record (treated as "no duress PIN"; a dummy is written next). */
export function parseDuressRecord(raw: string | null): DuressRecord | null {
  if (!raw) return null;
  try {
    const r = JSON.parse(raw) as DuressRecord;
    if (r?.v !== DURESS_RECORD_VERSION || typeof r.saltB64 !== "string" || typeof r.tagB64 !== "string") return null;
    if (base64ToBytes(r.saltB64).length !== DURESS_SALT_BYTES || base64ToBytes(r.tagB64).length !== DURESS_TAG_BYTES) return null;
    return { v: r.v, saltB64: r.saltB64, tagB64: r.tagB64 };
  } catch {
    return null;
  }
}
