/**
 * Step 9: safety number from the master identity keys + USK cross-signatures.
 *
 * Safety number: one 60-digit number per pair of accounts, derived from both MIK public keys (not
 * from per-device identity keys), so it stays the same when either side adds, removes or
 * re-installs a device. Each side contributes 30 digits:
 *   SHA-512 iterated 5200× over (version ‖ "gdot-sn-v2" ‖ MIK ‖ userId), first 30 bytes → six
 *   5-byte chunks → each chunk mod 100000 → 5 digits.
 * The two halves are sorted so both people see the same number.
 *
 * Cross-signature: "I verified this contact" is our USK's Ed25519 signature over
 *   "gdot/contact-verify/v1" ‖ len(ours) ‖ ourUserId ‖ len(theirs) ‖ theirUserId ‖ theirMik ‖ u64(at)
 * It is checked against our own USK public key from our verified device list, and is synced to
 * our other devices (which can check it the same way).
 */
import { sha512 } from "@noble/hashes/sha2.js";

import { appLockStore } from "@/lib/session/app-lock-store";

import { bytesToHex, concatBytes, utf8 } from "./bytes";
import { cachedSafetyDigits } from "./safety-number-cache";
import { signEd25519, verifyEd25519 } from "./signatures";

const SN_VERSION = 2;
const SN_ITERATIONS = 5200;
const SN_LABEL = utf8("gdot-sn-v2");
const CROSS_SIG_LABEL = utf8("gdot/contact-verify/v1");

function halfDigits(mik: Uint8Array, userId: string): string {
  const key = JSON.stringify([bytesToHex(mik), userId]);
  return cachedSafetyDigits(
    key,
    () => computeHalfDigits(mik, userId),
    appLockStore.isUnlocked,
  );
}

function computeHalfDigits(mik: Uint8Array, userId: string): string {
  let h: Uint8Array = sha512(concatBytes(new Uint8Array([0, SN_VERSION]), SN_LABEL, mik, utf8(userId)));
  for (let i = 1; i < SN_ITERATIONS; i++) h = sha512(concatBytes(h, mik));
  let out = "";
  for (let c = 0; c < 6; c++) {
    let v = 0;
    for (let b = 0; b < 5; b++) v = v * 256 + h[c * 5 + b]!;
    out += String(v % 100000).padStart(5, "0");
  }
  return out;
}

/** 60 digits, identical on both sides. */
export function mikSafetyNumber(
  local: { userId: string; mikPublic: Uint8Array },
  peer: { userId: string; mikPublic: Uint8Array },
): string {
  const a = halfDigits(local.mikPublic, local.userId);
  const b = halfDigits(peer.mikPublic, peer.userId);
  return a < b ? a + b : b + a;
}

/** "12345 67890 …" in groups of five. */
export function formatSafetyNumber(digits: string): string {
  return digits.replace(/(\d{5})(?=\d)/g, "$1 ");
}

function u64(n: number): Uint8Array {
  const out = new Uint8Array(8);
  const v = Math.max(0, Math.floor(n));
  const hi = Math.floor(v / 0x1_0000_0000);
  const lo = v % 0x1_0000_0000;
  new DataView(out.buffer).setUint32(0, hi);
  new DataView(out.buffer).setUint32(4, lo);
  return out;
}

function lenPrefixed(s: string): Uint8Array {
  const b = utf8(s);
  if (b.length > 255) throw new Error("id too long");
  return concatBytes(new Uint8Array([b.length]), b);
}

export function crossSigMessage(ownUserId: string, peerUserId: string, peerMik: Uint8Array, at: number): Uint8Array {
  return concatBytes(CROSS_SIG_LABEL, lenPrefixed(ownUserId), lenPrefixed(peerUserId), peerMik, u64(at));
}

export function signContact(uskSeed: Uint8Array, ownUserId: string, peerUserId: string, peerMik: Uint8Array, at: number): Uint8Array {
  return signEd25519(uskSeed, crossSigMessage(ownUserId, peerUserId, peerMik, at));
}

export function checkContactSig(
  uskPublic: Uint8Array,
  ownUserId: string,
  peerUserId: string,
  peerMik: Uint8Array,
  at: number,
  sig: Uint8Array,
): boolean {
  if (sig.length !== 64) return false;
  return verifyEd25519(uskPublic, crossSigMessage(ownUserId, peerUserId, peerMik, at), sig);
}

export { clearSafetyNumberCache } from "./safety-number-cache";
