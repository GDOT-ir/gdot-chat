/**
 * Round 4: signed pin-rotation statements.
 *
 * The server operator signs a statement OFFLINE with a CA key whose SPKI this phone already pins
 * (the current project intermediate, its backup, or the offline root when its pin is known); the
 * server only serves the file (GET /v1/server/info → pinRotations). The server itself never holds
 * a CA key and cannot make a phone trust a new key.
 *
 *   signed = { statement: base64(JSON bytes), signerSpki: base64(DER SubjectPublicKeyInfo, P-256),
 *              signature: base64(DER ECDSA-SHA256 over "gdot/pin-rotation/v1\n" ‖ JSON bytes) }
 *   JSON   = { v: 1, serverId, seq, addPins: [...], backupPins: [...], removePins: [...],
 *              notBefore: unix seconds, notAfter: unix seconds | null }
 *
 * Accepted only if: sha256(signerSpki) is a pin this phone currently trusts, the signature
 * verifies, serverId matches the profile, seq is higher than the last one applied (no rollback /
 * replay), now ≥ notBefore, and the result still has at least one pin. Removed pins keep matching
 * until notAfter so the switch-over has no gap.
 */
import { p256 } from "@noble/curves/nist.js";
import { sha256 } from "@noble/hashes/sha256";

import { base64ToBytes, bytesToBase64 } from "@/lib/crypto/encoding";

import { effectivePins, MAX_PINS, parsePin, type ServerProfile, type SpkiPin } from "./profile-types";

export const ROTATION_LABEL = new TextEncoder().encode("gdot/pin-rotation/v1\n");
/** DER prefix of a P-256 SubjectPublicKeyInfo (id-ecPublicKey, prime256v1, uncompressed point). */
const P256_SPKI_PREFIX = Uint8Array.from([
  0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01,
  0x07, 0x03, 0x42, 0x00,
]);
const MAX_STATEMENT_BYTES = 4096;

export type SignedRotation = { statement: string; signerSpki: string; signature: string };
export type RotationStatement = {
  v: 1;
  serverId: string;
  seq: number;
  addPins: string[];
  backupPins: string[];
  removePins: string[];
  notBefore: number;
  notAfter: number | null;
};

export type RotationCheck =
  | { ok: true; statement: RotationStatement }
  | { ok: false; reason: "malformed" | "untrusted_signer" | "bad_signature" | "wrong_server" | "old_seq" | "not_yet" | "no_pins_left" };

export function spkiPin(spkiDer: Uint8Array): string {
  return bytesToBase64(sha256(spkiDer));
}

/** The uncompressed P-256 point inside a P-256 SPKI, or null for any other key type. */
export function p256PointFromSpki(spki: Uint8Array): Uint8Array | null {
  if (spki.length !== P256_SPKI_PREFIX.length + 65) return null;
  for (let i = 0; i < P256_SPKI_PREFIX.length; i++) if (spki[i] !== P256_SPKI_PREFIX[i]) return null;
  const point = spki.slice(P256_SPKI_PREFIX.length);
  return point[0] === 0x04 ? point : null;
}

export function p256Spki(point: Uint8Array): Uint8Array {
  const out = new Uint8Array(P256_SPKI_PREFIX.length + point.length);
  out.set(P256_SPKI_PREFIX, 0);
  out.set(point, P256_SPKI_PREFIX.length);
  return out;
}

function parseStatement(bytes: Uint8Array): RotationStatement | null {
  if (bytes.length > MAX_STATEMENT_BYTES) return null;
  let o: Partial<RotationStatement>;
  try {
    o = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as Partial<RotationStatement>;
  } catch {
    return null;
  }
  const pinArr = (v: unknown): string[] | null => {
    if (v === undefined) return [];
    if (!Array.isArray(v) || v.length > MAX_PINS) return null;
    try {
      return v.map((x) => parsePin(String(x)));
    } catch {
      return null;
    }
  };
  if (!o || o.v !== 1 || typeof o.serverId !== "string" || !o.serverId || !Number.isSafeInteger(o.seq) || (o.seq as number) < 1) return null;
  if (!Number.isFinite(o.notBefore) || !(o.notAfter === null || o.notAfter === undefined || Number.isFinite(o.notAfter))) return null;
  const addPins = pinArr(o.addPins);
  const backupPins = pinArr(o.backupPins);
  const removePins = pinArr(o.removePins);
  if (!addPins || !backupPins || !removePins) return null;
  if (removePins.length > 0 && (o.notAfter === null || o.notAfter === undefined)) return null;
  return {
    v: 1,
    serverId: o.serverId,
    seq: o.seq as number,
    addPins,
    backupPins,
    removePins,
    notBefore: o.notBefore as number,
    notAfter: (o.notAfter ?? null) as number | null,
  };
}

/** Verify one signed statement against what this profile currently trusts. */
export function checkRotation(r: SignedRotation, profile: Pick<ServerProfile, "serverId" | "pins" | "backupPins" | "rotationSeq">, nowMs: number): RotationCheck {
  let statementBytes: Uint8Array, spki: Uint8Array, sig: Uint8Array;
  try {
    statementBytes = base64ToBytes(r.statement);
    spki = base64ToBytes(r.signerSpki);
    sig = base64ToBytes(r.signature);
  } catch {
    return { ok: false, reason: "malformed" };
  }
  const point = p256PointFromSpki(spki);
  if (!point) return { ok: false, reason: "malformed" };
  if (!effectivePins(profile, nowMs).includes(spkiPin(spki))) return { ok: false, reason: "untrusted_signer" };
  const msg = new Uint8Array(ROTATION_LABEL.length + statementBytes.length);
  msg.set(ROTATION_LABEL, 0);
  msg.set(statementBytes, ROTATION_LABEL.length);
  let valid = false;
  try {
    valid = p256.verify(sig, msg, point, { prehash: true, lowS: false, format: "der" });
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, reason: "bad_signature" };
  const st = parseStatement(statementBytes);
  if (!st) return { ok: false, reason: "malformed" };
  if (!profile.serverId || st.serverId !== profile.serverId) return { ok: false, reason: "wrong_server" };
  if (st.seq <= profile.rotationSeq) return { ok: false, reason: "old_seq" };
  if (st.notBefore * 1000 > nowMs) return { ok: false, reason: "not_yet" };
  const after = applyRotation(profile as ServerProfile, st, nowMs);
  if (effectivePins(after, (st.notAfter ?? 0) * 1000 + 1).length === 0) return { ok: false, reason: "no_pins_left" };
  return { ok: true, statement: st };
}

/** The profile after a verified statement (pure). */
export function applyRotation<P extends Pick<ServerProfile, "pins" | "backupPins" | "rotationSeq">>(profile: P, st: RotationStatement, nowMs: number): P {
  const mk = (sha: string, label: string): SpkiPin => ({ sha256: sha, label, source: "rotation", addedAt: nowMs });
  const retire = (p: SpkiPin): SpkiPin => (st.removePins.includes(p.sha256) ? { ...p, removeAfter: (st.notAfter ?? 0) * 1000 } : p);
  const pins = profile.pins.map(retire);
  for (const a of st.addPins) if (!pins.some((p) => p.sha256 === a)) pins.push(mk(a, "Rotation " + st.seq));
  let backupPins = profile.backupPins.map(retire);
  for (const b of st.backupPins) if (!pins.some((p) => p.sha256 === b) && !backupPins.some((p) => p.sha256 === b)) backupPins.push(mk(b, "Rotation " + st.seq + " backup"));
  backupPins = backupPins.filter((p) => !pins.some((q) => q.sha256 === p.sha256));
  // Drop pins whose retirement time has passed (keeps the list short).
  const live = (p: SpkiPin) => p.removeAfter == null || p.removeAfter > nowMs;
  return { ...profile, pins: pins.filter(live).slice(-MAX_PINS), backupPins: backupPins.filter(live).slice(-MAX_PINS), rotationSeq: st.seq };
}

/** Apply every statement that checks out, in sequence order; returns the new profile and what happened. */
export function applyRotations<P extends Pick<ServerProfile, "serverId" | "pins" | "backupPins" | "rotationSeq">>(
  profile: P,
  signed: SignedRotation[],
  nowMs: number,
): { profile: P; applied: number[]; rejected: { seq: number | null; reason: string }[] } {
  const parsed = signed
    .slice(0, 32)
    .map((s) => {
      let seq: number | null = null;
      try {
        const o = JSON.parse(new TextDecoder().decode(base64ToBytes(s.statement))) as { seq?: unknown };
        seq = Number.isSafeInteger(o.seq) ? (o.seq as number) : null;
      } catch {
        seq = null;
      }
      return { s, seq };
    })
    .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  let cur = profile;
  const applied: number[] = [];
  const rejected: { seq: number | null; reason: string }[] = [];
  for (const { s, seq } of parsed) {
    const c = checkRotation(s, cur, nowMs);
    if (c.ok) {
      cur = applyRotation(cur, c.statement, nowMs);
      applied.push(c.statement.seq);
    } else if (c.reason !== "old_seq") rejected.push({ seq, reason: c.reason });
  }
  return { profile: cur, applied, rejected };
}
