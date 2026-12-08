/**
 * Signature primitives for the identity hierarchy. Verification only depends on public data,
 * so the same rules run on every client and on the server (C#: DeviceListSignatures.cs).
 *
 *  - Ed25519 (MIK, USK): RFC 8032 strict verification (`zip215: false`), the same family of
 *    rules libsodium/NSec applies on the server.
 *  - P-256 ECDSA (DSK): SHA-256 over the message, 64-byte r||s (IEEE P1363). High-S signatures
 *    are accepted because Secure Enclave / Android Keystore do not normalise S; the list hash
 *    never covers signatures, so malleability does not matter.
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import { p256 } from "@noble/curves/nist.js";

import { dskCertMessage, dskEndorseMessage, listSigMessage, uskCertMessage } from "./hash";
import { DSK_PUBLIC_LEN, ED25519_PUBLIC_LEN, SIG_LEN, type DeviceEntry, type DeviceList, type SignedDeviceList } from "./types";

export function verifyEd25519(publicKey: Uint8Array, message: Uint8Array, sig: Uint8Array): boolean {
  if (publicKey.length !== ED25519_PUBLIC_LEN || sig.length !== SIG_LEN) return false;
  try {
    return ed25519.verify(sig, message, publicKey, { zip215: false });
  } catch {
    return false;
  }
}

export function verifyP256(publicKey: Uint8Array, message: Uint8Array, sig: Uint8Array): boolean {
  if (publicKey.length !== DSK_PUBLIC_LEN || publicKey[0] !== 0x04 || sig.length !== SIG_LEN) return false;
  try {
    return p256.verify(sig, message, publicKey, { prehash: true, lowS: false, format: "compact" });
  } catch {
    return false;
  }
}

/** True when `publicKey` is an uncompressed point on P-256. */
export function isValidP256Public(publicKey: Uint8Array): boolean {
  if (publicKey.length !== DSK_PUBLIC_LEN || publicKey[0] !== 0x04) return false;
  try {
    p256.Point.fromBytes(publicKey).assertValidity();
    return true;
  } catch {
    return false;
  }
}

export function signEd25519(seed: Uint8Array, message: Uint8Array): Uint8Array {
  return ed25519.sign(message, seed);
}

export function ed25519PublicFromSeed(seed: Uint8Array): Uint8Array {
  return ed25519.getPublicKey(seed);
}

/** Software P-256 signature (deterministic RFC 6979, low-S) — software DSK and tests only. */
export function signP256Software(privateKey: Uint8Array, message: Uint8Array): Uint8Array {
  return p256.sign(message, privateKey, { prehash: true, lowS: true }).toCompactRawBytes();
}

export function p256PublicFromPrivate(privateKey: Uint8Array): Uint8Array {
  return p256.getPublicKey(privateKey, false);
}

/**
 * Time-based activation: a PENDING device counts as ACTIVE once `atMs >= activatesAt`
 * (and no later version removed it — that is the caller's chain walk).
 */
export function isActiveAt(device: DeviceEntry, atMs: number): boolean {
  if (device.state === "ACTIVE") return true;
  return device.activatesAt !== null && atMs >= device.activatesAt;
}

export type ListSignatureKeys = {
  /** The pinned MIK of the account (never trust `list.mikPublic` alone for MIK-signed changes). */
  mikPublic?: Uint8Array | null;
  /** DSK public of a device that was ACTIVE in the previous version, or null. */
  dskPublicFor?: (deviceId: string) => Uint8Array | null;
};

/** Verify the list signature(s) against keys the caller already trusts. */
export function verifyListSignatures(signed: SignedDeviceList, keys: ListSignatureKeys): boolean {
  const msg = listSigMessage(signed.body);
  const s = signed.signer;
  if (s.kind === "MIK") {
    return !!keys.mikPublic && signed.sigs.length === 1 && verifyEd25519(keys.mikPublic, msg, signed.sigs[0]);
  }
  const dsk = (id: string) => keys.dskPublicFor?.(id) ?? null;
  if (s.kind === "DSK") {
    const pub = dsk(s.deviceId);
    return !!pub && signed.sigs.length === 1 && verifyP256(pub, msg, signed.sigs[0]);
  }
  if (s.deviceIdA === s.deviceIdB || signed.sigs.length !== 2) return false;
  const a = dsk(s.deviceIdA);
  const b = dsk(s.deviceIdB);
  return !!a && !!b && verifyP256(a, msg, signed.sigs[0]) && verifyP256(b, msg, signed.sigs[1]);
}

/** USK certificate in the list, checked against the list's MIK. */
export function verifyUskCert(list: DeviceList): boolean {
  return verifyEd25519(list.mikPublic, uskCertMessage(list.accountId, list.uskPublic), list.uskCertSig);
}

/**
 * The device's DSK certificate chains to the list's MIK: directly (MIK) or through
 * endorsements by devices that were active at `list.issuedAt` and themselves chain to the MIK.
 */
export function verifyDskCertChain(list: DeviceList, deviceId: string): boolean {
  const byId = new Map(list.devices.map((d) => [d.deviceId, d]));
  const seen = new Set<string>();
  let cur = byId.get(deviceId);
  while (cur) {
    if (seen.has(cur.deviceId)) return false;
    seen.add(cur.deviceId);
    if (!isValidP256Public(cur.dskPublic)) return false;
    const fields = {
      accountId: list.accountId,
      deviceId: cur.deviceId,
      dskPublic: cur.dskPublic,
      identityKey: cur.identityKey,
      hwLevel: cur.hwLevel,
    };
    if (cur.dskCert.kind === "MIK") {
      return verifyEd25519(list.mikPublic, dskCertMessage(fields), cur.dskCert.sig);
    }
    const endorser = byId.get(cur.dskCert.endorserDeviceId);
    if (!endorser || !isActiveAt(endorser, list.issuedAt)) return false;
    const msg = dskEndorseMessage({ ...fields, endorserDeviceId: endorser.deviceId });
    if (!verifyP256(endorser.dskPublic, msg, cur.dskCert.sig)) return false;
    cur = endorser;
  }
  return false;
}

/** USK cert plus every device's DSK chain. */
export function verifyAllCerts(list: DeviceList): boolean {
  return verifyUskCert(list) && list.devices.every((d) => verifyDskCertChain(list, d.deviceId));
}
