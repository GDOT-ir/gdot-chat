/**
 * GDOTMESH2 signed LAN beacon, NSD TXT, and GDOTMBC2 MIK-bound beacon certificate helpers (SEC-59).
 *
 * Mirrors modules/gdot-mesh/android/src/main/java/expo/modules/gdotmesh/MeshBeaconAuth.kt
 * byte-for-byte:
 * - Beacon key: ECDSA P-256 (secp256r1) SHA-256, 65-byte uncompressed pubkey, 64-byte raw r||s sig
 * - Self-certifying peerId: "gdot-" + first 32 lowercase hex chars of SHA-256(beaconPub65)
 * - Certificate (GDOTMBC2): binds beaconPub65 to (userId, deviceId, issuedAt, expiresAt <= 24h, serial)
 *   signed by the device's hardware P-256 DSK, which is authorized by the account's MIK-signed device list.
 * - UDP beacon (GDOTMESH2) carries certHashHex16 (first 16 hex of SHA-256(cert)) so packets stay well under 512 bytes.
 */
import { p256 } from "@noble/curves/p256";
import { base64UrlToBytes, bytesToBase64Url, bytesToText, textToBytes } from "@/lib/crypto/encoding";
import { bytesToHex, fastSha256, secureRandomBytes } from "@/lib/crypto/fast-crypto";

export const BEACON_VERSION = "GDOTMESH2";
export const BEACON_PREFIX = "GDOTMESH2|";
export const CERT_VERSION = "GDOTMBC2";
export const CERT_PREFIX = "GDOTMBC2|";
export const NSD_SIGN_PREFIX = "GDOTMESH2-NSD|";
export const NSD_TXT_VERSION = "2";
export const MAX_BEACON_BYTES = 512;
export const MAX_CERT_BYTES = 512;
export const MAX_CERT_LIFETIME_SECONDS = 86_400; // 24 hours
export const MIN_PORT = 1024;
export const MAX_PORT = 65535;
export const MAX_SKEW_SECONDS = 120;
export const MAX_SEEN_NONCES = 512;
export const MAX_RATE_LIMIT_IPS = 256;
export const MAX_TRUSTED_DEVICES = 1024;
export const MAX_UNVERIFIED_PEERS = 16;

const PEER_ID_RE = /^gdot-[0-9a-f]{32}$/;
const HEX16_RE = /^[0-9a-f]{16}$/;
const ENTITY_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const PORT_RE = /^[0-9]{4,5}$/;
const TIMESTAMP_RE = /^[0-9]{1,12}$/;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;

export interface BeaconKeyPair {
  privateKey: Uint8Array;
  publicKey: Uint8Array; // 65-byte uncompressed SEC1 point
  peerId: string;
}

export interface VerifiedBeacon {
  peerId: string;
  port: number;
  isHotspotHost: boolean;
  timestampSec: number;
  nonceHex: string;
  publicKey: Uint8Array;
  certHashHex16: string;
}

export interface VerifiedBeaconCert {
  raw: string;
  beaconPublicKey: Uint8Array;
  peerId: string;
  userId: string;
  deviceId: string;
  issuedAtSec: number;
  expiresAtSec: number;
  serialHex: string;
  dskPublicKey: Uint8Array;
  certHashHex16: string;
}

export type CertTrustStatus = "TRUSTED" | "UNVERIFIED_UNKNOWN_SENDER" | "REJECTED";

export interface TrustedDeviceKey {
  userId: string;
  deviceId: string;
  dskPublic: Uint8Array;
}

export function isValidPeerId(peerId: string): boolean {
  return PEER_ID_RE.test(peerId);
}

export function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port >= MIN_PORT && port <= MAX_PORT;
}

export function isValidCertHash(hash: string): boolean {
  return HEX16_RE.test(hash);
}

export function isValidEntityId(id: string): boolean {
  return ENTITY_ID_RE.test(id);
}

export function derivePeerId(uncompressedPubKey65: Uint8Array): string {
  if (uncompressedPubKey65.length !== 65 || uncompressedPubKey65[0] !== 0x04) {
    throw new Error("Public key must be a 65-byte uncompressed P-256 point");
  }
  const digest = fastSha256(uncompressedPubKey65);
  return "gdot-" + bytesToHex(digest.subarray(0, 16));
}

export function certHashHex16(cert: string): string {
  const digest = fastSha256(textToBytes(cert));
  return bytesToHex(digest.subarray(0, 8));
}

export function createBeaconKeyPair(privateKey?: Uint8Array): BeaconKeyPair {
  const priv = privateKey ?? p256.utils.randomPrivateKey();
  const pub = p256.getPublicKey(priv, false);
  return {
    privateKey: priv,
    publicKey: pub,
    peerId: derivePeerId(pub),
  };
}

function bytesEqualConstTime(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function signMessage(message: Uint8Array, privateKey: Uint8Array): Uint8Array {
  const digest = fastSha256(message);
  return p256.sign(digest, privateKey, { lowS: true, prehash: false }).toCompactRawBytes();
}

function verifyMessage(message: Uint8Array, sigRaw64: Uint8Array, pubKey65: Uint8Array): boolean {
  if (sigRaw64.length !== 64 || pubKey65.length !== 65 || pubKey65[0] !== 0x04) return false;
  try {
    const digest = fastSha256(message);
    return p256.verify(sigRaw64, digest, pubKey65, { prehash: false });
  } catch {
    return false;
  }
}

export class TrustedDeviceDirectory {
  private readonly knownUserIds = new Set<string>();
  private readonly devices = new Map<string, Uint8Array>();

  constructor(private readonly maxDevices: number = MAX_TRUSTED_DEVICES) {}

  replaceSnapshot(knownUsers: Iterable<string>, devices: readonly TrustedDeviceKey[]): void {
    this.knownUserIds.clear();
    this.devices.clear();
    const cap = Math.min(this.maxDevices, MAX_TRUSTED_DEVICES);
    for (const u of knownUsers) {
      if (this.knownUserIds.size >= cap) break;
      if (isValidEntityId(u)) this.knownUserIds.add(u);
    }
    for (const d of devices) {
      if (this.devices.size >= cap) break;
      if (!isValidEntityId(d.userId) || !isValidEntityId(d.deviceId)) continue;
      if (d.dskPublic.length !== 65 || d.dskPublic[0] !== 0x04) continue;
      this.knownUserIds.add(d.userId);
      this.devices.set(`${d.userId}|${d.deviceId}`, d.dskPublic.slice());
    }
  }

  evaluate(cert: VerifiedBeaconCert): CertTrustStatus {
    if (!this.knownUserIds.has(cert.userId)) return "UNVERIFIED_UNKNOWN_SENDER";
    const expected = this.devices.get(`${cert.userId}|${cert.deviceId}`);
    if (!expected) return "REJECTED";
    return bytesEqualConstTime(expected, cert.dskPublicKey) ? "TRUSTED" : "REJECTED";
  }
}

export async function buildSignedBeaconCert(params: {
  beaconPublicKey: Uint8Array;
  dskPublicKey: Uint8Array;
  signWithDsk: (body: Uint8Array) => Promise<Uint8Array> | Uint8Array;
  userId: string;
  deviceId: string;
  issuedAtSec: number;
  expiresAtSec: number;
  serialHex?: string;
}): Promise<string> {
  const {
    beaconPublicKey,
    dskPublicKey,
    signWithDsk,
    userId,
    deviceId,
    issuedAtSec,
    expiresAtSec,
    serialHex = bytesToHex(secureRandomBytes(8)),
  } = params;
  if (beaconPublicKey.length !== 65 || beaconPublicKey[0] !== 0x04) {
    throw new Error("beaconPublicKey must be 65-byte uncompressed P-256 point");
  }
  if (dskPublicKey.length !== 65 || dskPublicKey[0] !== 0x04) {
    throw new Error("dskPublicKey must be 65-byte uncompressed P-256 point");
  }
  if (!isValidEntityId(userId) || !isValidEntityId(deviceId)) {
    throw new Error("Invalid userId or deviceId");
  }
  if (
    !Number.isInteger(issuedAtSec) ||
    !Number.isInteger(expiresAtSec) ||
    expiresAtSec <= issuedAtSec ||
    expiresAtSec - issuedAtSec > MAX_CERT_LIFETIME_SECONDS
  ) {
    throw new Error("Cert lifetime must be 1..86400 seconds");
  }
  if (!HEX16_RE.test(serialHex)) {
    throw new Error("serialHex must be 16 lowercase hex chars");
  }

  const beaconPkB64 = bytesToBase64Url(beaconPublicKey);
  const dskPkB64 = bytesToBase64Url(dskPublicKey);
  const body = `${CERT_PREFIX}${beaconPkB64}|${userId}|${deviceId}|${issuedAtSec}|${expiresAtSec}|${serialHex}|${dskPkB64}`;
  const sigRaw = await signWithDsk(textToBytes(body));
  if (sigRaw.length !== 64) {
    throw new Error("DSK signature must be 64-byte raw r||s");
  }
  const cert = `${body}|${bytesToBase64Url(sigRaw)}`;
  if (textToBytes(cert).length > MAX_CERT_BYTES) {
    throw new Error("Beacon cert exceeds MAX_CERT_BYTES");
  }
  return cert;
}

export function parseAndVerifyBeaconCert(
  raw: Uint8Array | string,
  options: {
    nowSec?: number;
    expectedPeerId?: string;
    expectedBeaconPublicKey?: Uint8Array;
    expectedCertHashHex16?: string;
  } = {},
): VerifiedBeaconCert | null {
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  const bytes = typeof raw === "string" ? textToBytes(raw) : raw;
  if (bytes.length === 0 || bytes.length > MAX_CERT_BYTES) return null;
  let certStr: string;
  try {
    certStr = bytesToText(bytes);
  } catch {
    return null;
  }
  if (!certStr.startsWith(CERT_PREFIX)) return null;
  const parts = certStr.split("|");
  if (parts.length !== 9 || parts[0] !== CERT_VERSION) return null;

  const [, beaconPkB64, userId, deviceId, issuedStr, expiresStr, serialHex, dskPkB64, sigB64] = parts;
  if (!isValidEntityId(userId) || !isValidEntityId(deviceId)) return null;
  if (!TIMESTAMP_RE.test(issuedStr) || !TIMESTAMP_RE.test(expiresStr)) return null;
  const issuedAtSec = Number(issuedStr);
  const expiresAtSec = Number(expiresStr);
  if (expiresAtSec <= issuedAtSec || expiresAtSec - issuedAtSec > MAX_CERT_LIFETIME_SECONDS) {
    return null;
  }
  if (issuedAtSec > nowSec + MAX_SKEW_SECONDS || expiresAtSec <= nowSec) return null;
  if (!HEX16_RE.test(serialHex)) return null;
  if (!B64URL_RE.test(beaconPkB64) || !B64URL_RE.test(dskPkB64) || !B64URL_RE.test(sigB64)) {
    return null;
  }

  let beaconPub: Uint8Array;
  let dskPub: Uint8Array;
  let sigRaw: Uint8Array;
  try {
    beaconPub = base64UrlToBytes(beaconPkB64);
    dskPub = base64UrlToBytes(dskPkB64);
    sigRaw = base64UrlToBytes(sigB64);
  } catch {
    return null;
  }
  if (beaconPub.length !== 65 || beaconPub[0] !== 0x04) return null;
  if (dskPub.length !== 65 || dskPub[0] !== 0x04) return null;
  if (sigRaw.length !== 64) return null;

  const peerId = derivePeerId(beaconPub);
  if (options.expectedPeerId && peerId !== options.expectedPeerId) return null;
  if (
    options.expectedBeaconPublicKey &&
    !bytesEqualConstTime(beaconPub, options.expectedBeaconPublicKey)
  ) {
    return null;
  }
  const actualHash = certHashHex16(certStr);
  if (options.expectedCertHashHex16 && actualHash !== options.expectedCertHashHex16) return null;

  const body = certStr.slice(0, certStr.lastIndexOf("|"));
  if (!verifyMessage(textToBytes(body), sigRaw, dskPub)) return null;

  return {
    raw: certStr,
    beaconPublicKey: beaconPub,
    peerId,
    userId,
    deviceId,
    issuedAtSec,
    expiresAtSec,
    serialHex,
    dskPublicKey: dskPub,
    certHashHex16: actualHash,
  };
}

export class BeaconReplayCache {
  private readonly seen = new Map<string, number>();

  constructor(
    private readonly maxEntries: number = MAX_SEEN_NONCES,
    private readonly windowSeconds: number = MAX_SKEW_SECONDS * 2,
  ) {}

  checkAndRecord(peerId: string, nonceHex: string, nowSec: number): boolean {
    for (const [k, ts] of this.seen) {
      if (nowSec - ts > this.windowSeconds) this.seen.delete(k);
    }
    const key = peerId + "|" + nonceHex;
    const prev = this.seen.get(key);
    if (prev !== undefined && Math.abs(nowSec - prev) <= this.windowSeconds) {
      return false;
    }
    if (this.seen.size >= this.maxEntries) {
      const oldest = this.seen.keys().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    this.seen.set(key, nowSec);
    return true;
  }

  clear(): void {
    this.seen.clear();
  }
}

export class IpTokenBucketLimiter {
  private readonly buckets = new Map<string, { tokens: number; lastMs: number }>();

  constructor(
    private readonly maxIps: number = MAX_RATE_LIMIT_IPS,
    private readonly burst: number = 10,
    private readonly refillPerSecond: number = 2,
  ) {}

  tryAcquire(senderIp: string, nowMs: number = Date.now()): boolean {
    if (!senderIp || senderIp.length > 64) return false;
    let bucket = this.buckets.get(senderIp);
    if (!bucket) {
      if (this.buckets.size >= this.maxIps) {
        const oldest = this.buckets.keys().next().value;
        if (oldest !== undefined) this.buckets.delete(oldest);
      }
      bucket = { tokens: this.burst, lastMs: nowMs };
    } else {
      this.buckets.delete(senderIp);
    }
    this.buckets.set(senderIp, bucket);

    const elapsedMs = Math.max(0, nowMs - bucket.lastMs);
    if (elapsedMs > 0) {
      bucket.tokens = Math.min(this.burst, bucket.tokens + (elapsedMs / 1000) * this.refillPerSecond);
      bucket.lastMs = nowMs;
    }
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return true;
    }
    return false;
  }
}

export function buildSignedBeacon(
  keys: BeaconKeyPair,
  port: number,
  isHotspotHost: boolean,
  certHashHex: string,
  nowSec: number = Math.floor(Date.now() / 1000),
  nonceHex: string = bytesToHex(secureRandomBytes(8)),
): string {
  if (!isValidPeerId(keys.peerId)) throw new Error("Invalid signer peerId");
  if (!isValidPort(port)) throw new Error("Port out of range");
  if (!HEX16_RE.test(nonceHex)) throw new Error("Invalid nonce");
  if (!isValidCertHash(certHashHex)) throw new Error("Invalid certHashHex16");

  const pkB64 = bytesToBase64Url(keys.publicKey);
  const body = `${BEACON_PREFIX}${keys.peerId}|${port}|${isHotspotHost ? "1" : "0"}|${nowSec}|${nonceHex}|${pkB64}|${certHashHex}`;
  const sigB64 = bytesToBase64Url(signMessage(textToBytes(body), keys.privateKey));
  const beacon = `${body}|${sigB64}`;
  if (textToBytes(beacon).length > MAX_BEACON_BYTES) throw new Error("Beacon exceeds max bytes");
  return beacon;
}

export function parseAndVerifyBeacon(
  raw: Uint8Array | string,
  localPeerId: string,
  nowSec: number = Math.floor(Date.now() / 1000),
  replayCache?: BeaconReplayCache,
): VerifiedBeacon | null {
  const bytes = typeof raw === "string" ? textToBytes(raw) : raw;
  if (bytes.length === 0 || bytes.length > MAX_BEACON_BYTES) return null;
  let message: string;
  try {
    message = bytesToText(bytes);
  } catch {
    return null;
  }
  if (!message.startsWith(BEACON_PREFIX)) return null;
  const parts = message.split("|");
  if (parts.length !== 9 || parts[0] !== BEACON_VERSION) return null;

  const [, remotePeerId, portStr, hostFlag, tsStr, nonceHex, pkB64, certHash, sigB64] = parts;
  if (!isValidPeerId(remotePeerId) || remotePeerId === localPeerId) return null;
  if (!PORT_RE.test(portStr)) return null;
  const port = Number(portStr);
  if (!isValidPort(port)) return null;
  if (hostFlag !== "0" && hostFlag !== "1") return null;
  if (!TIMESTAMP_RE.test(tsStr)) return null;
  const tsSec = Number(tsStr);
  if (Math.abs(nowSec - tsSec) > MAX_SKEW_SECONDS) return null;
  if (!HEX16_RE.test(nonceHex) || !isValidCertHash(certHash)) return null;
  if (!B64URL_RE.test(pkB64) || !B64URL_RE.test(sigB64)) return null;

  let pubBytes: Uint8Array;
  let sigRaw: Uint8Array;
  try {
    pubBytes = base64UrlToBytes(pkB64);
    sigRaw = base64UrlToBytes(sigB64);
  } catch {
    return null;
  }
  if (pubBytes.length !== 65 || pubBytes[0] !== 0x04 || sigRaw.length !== 64) return null;
  if (derivePeerId(pubBytes) !== remotePeerId) return null;

  const body = message.slice(0, message.lastIndexOf("|"));
  if (!verifyMessage(textToBytes(body), sigRaw, pubBytes)) return null;

  if (replayCache && !replayCache.checkAndRecord(remotePeerId, nonceHex, nowSec)) {
    return null;
  }

  return {
    peerId: remotePeerId,
    port,
    isHotspotHost: hostFlag === "1",
    timestampSec: tsSec,
    nonceHex,
    publicKey: pubBytes,
    certHashHex16: certHash,
  };
}

export function buildSignedNsdTxt(
  keys: BeaconKeyPair,
  certHashHex: string,
  nowSec: number = Math.floor(Date.now() / 1000),
  nonceHex: string = bytesToHex(secureRandomBytes(8)),
): Record<string, string> {
  if (!isValidPeerId(keys.peerId)) throw new Error("Invalid signer peerId");
  if (!HEX16_RE.test(nonceHex)) throw new Error("Invalid nonce");
  if (!isValidCertHash(certHashHex)) throw new Error("Invalid certHashHex16");
  const pkB64 = bytesToBase64Url(keys.publicKey);
  const body = `${NSD_SIGN_PREFIX}${keys.peerId}|${nowSec}|${nonceHex}|${pkB64}|${certHashHex}`;
  const sigB64 = bytesToBase64Url(signMessage(textToBytes(body), keys.privateKey));
  return {
    v: NSD_TXT_VERSION,
    pid: keys.peerId,
    ts: String(nowSec),
    n: nonceHex,
    pk: pkB64,
    ch: certHashHex,
    sig: sigB64,
  };
}

export function verifyNsdTxt(
  attrs: Record<string, string | undefined>,
  expectedServiceName: string,
  localPeerId: string,
  nowSec: number = Math.floor(Date.now() / 1000),
): { peerId: string; certHashHex16: string } | null {
  if (attrs.v !== NSD_TXT_VERSION) return null;
  const peerId = attrs.pid;
  if (!peerId || !isValidPeerId(peerId) || peerId === localPeerId) return null;
  if (expectedServiceName !== peerId) return null;
  const tsStr = attrs.ts;
  if (!tsStr || !TIMESTAMP_RE.test(tsStr)) return null;
  const tsSec = Number(tsStr);
  if (Math.abs(nowSec - tsSec) > MAX_SKEW_SECONDS) return null;
  const nonceHex = attrs.n;
  if (!nonceHex || !HEX16_RE.test(nonceHex)) return null;
  const certHash = attrs.ch;
  if (!certHash || !isValidCertHash(certHash)) return null;
  const pkB64 = attrs.pk;
  const sigB64 = attrs.sig;
  if (!pkB64 || !sigB64 || !B64URL_RE.test(pkB64) || !B64URL_RE.test(sigB64)) return null;

  let pubBytes: Uint8Array;
  let sigRaw: Uint8Array;
  try {
    pubBytes = base64UrlToBytes(pkB64);
    sigRaw = base64UrlToBytes(sigB64);
  } catch {
    return null;
  }
  if (pubBytes.length !== 65 || pubBytes[0] !== 0x04 || sigRaw.length !== 64) return null;
  if (derivePeerId(pubBytes) !== peerId) return null;

  const body = `${NSD_SIGN_PREFIX}${peerId}|${tsStr}|${nonceHex}|${pkB64}|${certHash}`;
  if (!verifyMessage(textToBytes(body), sigRaw, pubBytes)) return null;
  return { peerId, certHashHex16: certHash };
}
