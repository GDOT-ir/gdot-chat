/**
 * Phase 3 round 3 — the encrypted backup file (.gdotbackup): header, key schedule, chunk and
 * footer sealing. Pure functions (no file access) so they are testable with vectors.
 *
 *   master   = Argon2id(NFKC(trim(passphrase)), salt; m, t, p from the header, 32 bytes)
 *              — the parameters are checked against a floor and a maximum BEFORE deriving.
 *   k_x      = HKDF-SHA256(master, info = "gdot/backup/{x}/v1" || backupId), x ∈ header|chunk|footer|commit
 *   headerMac= HMAC-SHA256(k_header, "gdot/backup/header/v1" || headerBytes)   (wrong passphrase → fails here)
 *   chunk i  = AES-256-GCM(k_chunk, nonce = noncePrefix(8) || u32be(i),
 *                          aad = "gdot/backup/chunk/v1" || SHA256(headerBytes) || u32be(i) || u8 flags)
 *              flags: bit0 = deflate-compressed, bit1 = last data chunk. Plaintext is always exactly
 *              chunkBytes (records, then zero padding), so chunk sizes only show compressibility.
 *   footer   = AES-256-GCM(k_footer, nonce = noncePrefix || 0xFFFFFFFF, aad = "gdot/backup/footer/v1" || SHA256(headerBytes))
 *              over JSON { n, counts, h = SHA256(all plaintext chunks), c = commit }
 *   commit   = HMAC-SHA256(k_commit, "gdot/backup/commit/v1" || SHA256(headerBytes) || u32be(n) || h)
 *
 * Every key is new per file (fresh 16-byte salt and backupId), so (key, nonce) pairs never repeat.
 */
import {
  aes256GcmDecrypt,
  aes256GcmEncrypt,
  createFastSha256,
  fastHkdfSha256,
  fastHmacSha256,
  fastSha256,
  secureRandomBytes,
} from "@/lib/crypto/fast-crypto";
import { deflateSync, inflateSync } from "fflate";

import { base64ToBytes, base64UrlToBytes, bytesToBase64, bytesToBase64Url } from "@/lib/crypto/encoding";
import { derivePinArgon2Key } from "@/lib/crypto/pin-argon2";
import { backupServerTag } from "@/lib/servers/server-tag";
import { normalizePassphrase } from "./backup-passphrase";
import { bytesEqual, concatBytes, utf8, zeroize } from "@/lib/identity/bytes";

export const BACKUP_MAGIC = utf8("GDOTBK01");
/**
 * PERF-32 Option 2: format 3 moves bulk AEAD/HKDF/HMAC/SHA-256 to lib/crypto/fast-crypto
 * with strict chunked streaming. App is unreleased, so legacy formats 1 and 2 are rejected.
 */
export const BACKUP_FORMAT = 3;
export const BACKUP_FORMATS_READABLE = [3] as const;
export const BACKUP_FILE_EXT = "gdotbackup";
export const BACKUP_MIME = "application/octet-stream";
/** Plaintext bytes per chunk. */
export const BACKUP_CHUNK_BYTES = 1024 * 1024;
export const BACKUP_SALT_BYTES = 16;
export const BACKUP_ID_BYTES = 16;
export const BACKUP_NONCE_PREFIX_BYTES = 8;
export const BACKUP_TAG_BYTES = 16;
export const BACKUP_MAX_HEADER_BYTES = 4096;
export const BACKUP_MAX_FOOTER_BYTES = 64 * 1024;
/** Index reserved for the footer nonce; data chunks use 0 … 0xFFFFFFFE. */
export const BACKUP_FOOTER_INDEX = 0xffffffff;

export const FLAG_COMPRESSED = 1;
export const FLAG_LAST = 2;

export type BackupKdfParams = { m: number; t: number; p: number };
/** Target for new files: 64 MiB, 3 passes, 1 lane (same as the app PIN). */
export const BACKUP_KDF: BackupKdfParams = { m: 64 * 1024, t: 3, p: 1 };
/** A file may not ask for less (a weak or hostile header cannot make guessing cheap). */
export const BACKUP_KDF_FLOOR: BackupKdfParams = { m: 32 * 1024, t: 3, p: 1 };
/** …nor for more (a hostile header cannot exhaust the phone's memory or time). */
export const BACKUP_KDF_MAX: BackupKdfParams = { m: 256 * 1024, t: 10, p: 4 };

export type BackupErrorCode =
  | "NOT_A_BACKUP"
  | "UNSUPPORTED_VERSION"
  | "BAD_PARAMS"
  | "WRONG_PASSPHRASE"
  | "CORRUPT"
  | "TRUNCATED"
  | "WRONG_ACCOUNT"
  | "WRONG_SERVER"
  | "NO_SERVER_ID"
  | "BUSY"
  | "NO_SPACE"
  | "WEAK_PASSPHRASE"
  | "RATE_LIMITED"
  | "CANCELLED";

export class BackupError extends Error {
  constructor(
    readonly code: BackupErrorCode,
    message: string,
    readonly retryAt?: number,
  ) {
    super(message);
    this.name = "BackupError";
  }
}

export type BackupHeader = {
  format: number;
  app: string;
  created: number;
  /** First 16 bytes of SHA-256("gdot/backup/acct/v1" || accountId), base64url — not the id itself. */
  acct: string;
  /** Format 2: first 16 bytes of SHA-256("gdot/backup/srv/v1" || serverId), base64url. Absent in format 1. */
  srv?: string;
  kdf: { alg: "argon2id"; m: number; t: number; p: number; salt: string };
  aead: "aes-256-gcm";
  chunk: number;
  zip: "deflate";
  id: string;
  np: string;
};

export type BackupKeys = { header: Uint8Array; chunk: Uint8Array; footer: Uint8Array; commit: Uint8Array };

const u32 = (n: number) => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0);
  return b;
};

export function accountTag(accountId: string): string {
  return bytesToBase64Url(fastSha256(concatBytes(utf8("gdot/backup/acct/v1"), utf8(accountId))).slice(0, 16));
}

export { normalizePassphrase };

/** Throws BAD_PARAMS unless the KDF settings are Argon2id within [floor, max]. */
export function validateKdf(k: unknown): BackupKdfParams {
  const o = k as Partial<BackupHeader["kdf"]> | null;
  const int = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);
  if (
    !o ||
    o.alg !== "argon2id" ||
    !int(o.m) ||
    !int(o.t) ||
    !int(o.p) ||
    o.m < BACKUP_KDF_FLOOR.m ||
    o.m > BACKUP_KDF_MAX.m ||
    o.t < BACKUP_KDF_FLOOR.t ||
    o.t > BACKUP_KDF_MAX.t ||
    o.p < BACKUP_KDF_FLOOR.p ||
    o.p > BACKUP_KDF_MAX.p
  ) {
    throw new BackupError("BAD_PARAMS", "This backup asks for unsafe key settings and cannot be opened.");
  }
  return { m: o.m, t: o.t, p: o.p };
}

/** Canonical bytes (fixed key order, no spaces): what the hash, the MAC and every AAD cover. */
export function encodeHeader(h: BackupHeader): Uint8Array {
  const canon = {
    format: h.format,
    app: h.app,
    created: h.created,
    acct: h.acct,
    srv: h.srv,
    kdf: { alg: h.kdf.alg, m: h.kdf.m, t: h.kdf.t, p: h.kdf.p, salt: h.kdf.salt },
    aead: h.aead,
    chunk: h.chunk,
    zip: h.zip,
    id: h.id,
    np: h.np,
  };
  return utf8(JSON.stringify(canon));
}

function b64len(s: unknown, n: number, url = false): boolean {
  if (typeof s !== "string") return false;
  try {
    return (url ? base64UrlToBytes(s) : base64ToBytes(s)).length === n;
  } catch {
    return false;
  }
}

/** Strict parse: exact shape, supported values, and the bytes must be the canonical encoding. */
export function parseHeader(bytes: Uint8Array): BackupHeader {
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as Record<string, unknown>;
  } catch {
    throw new BackupError("CORRUPT", "The backup header cannot be read.");
  }
  if (!o || typeof o !== "object" || Array.isArray(o)) throw new BackupError("CORRUPT", "The backup header cannot be read.");
  if (typeof o.format === "number" && Number.isInteger(o.format) && o.format < BACKUP_FORMAT) {
    throw new BackupError("UNSUPPORTED_VERSION", `This backup uses an older unsupported format version (v${o.format}; expected v${BACKUP_FORMAT}).`);
  }
  if (!(BACKUP_FORMATS_READABLE as readonly unknown[]).includes(o.format)) {
    throw new BackupError("UNSUPPORTED_VERSION", "This backup was made by a newer version of the app.");
  }
  if (!b64len(o.srv, 16, true)) throw new BackupError("CORRUPT", "The backup header is not valid.");
  const kdf = o.kdf as Record<string, unknown> | undefined;
  validateKdf(kdf);
  if (
    typeof o.app !== "string" ||
    o.app.length > 64 ||
    typeof o.created !== "number" ||
    !Number.isFinite(o.created) ||
    !b64len(o.acct, 16, true) ||
    !b64len(kdf?.salt, BACKUP_SALT_BYTES) ||
    o.aead !== "aes-256-gcm" ||
    o.chunk !== BACKUP_CHUNK_BYTES ||
    o.zip !== "deflate" ||
    !b64len(o.id, BACKUP_ID_BYTES) ||
    !b64len(o.np, BACKUP_NONCE_PREFIX_BYTES)
  ) {
    throw new BackupError("CORRUPT", "The backup header is not valid.");
  }
  const h = o as unknown as BackupHeader;
  if (!bytesEqual(encodeHeader(h), bytes)) throw new BackupError("CORRUPT", "The backup header is not in canonical form.");
  return h;
}

/**
 * Round 4: a backup opens only on the server it was made for. Format 1 files (before server
 * profiles) came from the default server, so they open there only.
 */
export function checkBackupServer(h: BackupHeader, s: { serverId: string | null; isDefault: boolean }): void {
  if (!s.serverId) throw new BackupError("NO_SERVER_ID", "The app has not reached this server yet. Connect once, then restore.");
  if (h.srv !== backupServerTag(s.serverId)) throw new BackupError("WRONG_SERVER", "This backup belongs to an account on another server.");
}

export function newHeader(opts: { accountId: string; serverId: string; app: string; now: number; kdf?: BackupKdfParams }): BackupHeader {
  const kdf = validateKdf({ alg: "argon2id", ...(opts.kdf ?? BACKUP_KDF) });
  if (!opts.serverId) throw new BackupError("NO_SERVER_ID", "The app has not reached the server yet. Connect once, then make the backup.");
  return {
    format: BACKUP_FORMAT,
    app: opts.app.slice(0, 64),
    created: opts.now,
    acct: accountTag(opts.accountId),
    srv: backupServerTag(opts.serverId),
    kdf: { alg: "argon2id", m: kdf.m, t: kdf.t, p: kdf.p, salt: bytesToBase64(secureRandomBytes(BACKUP_SALT_BYTES)) },
    aead: "aes-256-gcm",
    chunk: BACKUP_CHUNK_BYTES,
    zip: "deflate",
    id: bytesToBase64(secureRandomBytes(BACKUP_ID_BYTES)),
    np: bytesToBase64(secureRandomBytes(BACKUP_NONCE_PREFIX_BYTES)),
  };
}

export type BackupKdfFn = (password: Uint8Array, salt: Uint8Array, params: BackupKdfParams) => Promise<Uint8Array>;

const defaultKdf: BackupKdfFn = (password, salt, k) => derivePinArgon2Key(password, salt, { alg: "argon2id", m: k.m, t: k.t, p: k.p, dkLen: 32 });

export async function deriveBackupKeys(passphrase: string, header: BackupHeader, kdf: BackupKdfFn = defaultKdf): Promise<BackupKeys> {
  const params = validateKdf(header.kdf); // floor / max BEFORE any work
  const pw = utf8(normalizePassphrase(passphrase));
  const master = await kdf(pw, base64ToBytes(header.kdf.salt), params);
  zeroize(pw);
  if (master.length !== 32) throw new BackupError("CORRUPT", "Key derivation failed.");
  const id = base64ToBytes(header.id);
  const sub = (x: string) => fastHkdfSha256(master, new Uint8Array(0), concatBytes(utf8("gdot/backup/" + x + "/v1"), id), 32);
  const keys = { header: sub("header"), chunk: sub("chunk"), footer: sub("footer"), commit: sub("commit") };
  zeroize(master);
  return keys;
}

export function wipeKeys(k: BackupKeys | null | undefined): void {
  if (k) zeroize(k.header, k.chunk, k.footer, k.commit);
}

export function headerMac(keys: BackupKeys, headerBytes: Uint8Array): Uint8Array {
  return fastHmacSha256(keys.header, concatBytes(utf8("gdot/backup/header/v1"), headerBytes));
}

/** Constant-time comparison of two MACs. */
export function macEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i]! ^ b[i]!;
  return d === 0;
}

export function chunkNonce(np: Uint8Array, index: number): Uint8Array {
  if (np.length !== BACKUP_NONCE_PREFIX_BYTES) throw new BackupError("CORRUPT", "bad nonce prefix");
  if (!Number.isInteger(index) || index < 0 || index > BACKUP_FOOTER_INDEX) throw new BackupError("CORRUPT", "bad chunk index");
  return concatBytes(np, u32(index));
}

export function chunkAad(headerHash: Uint8Array, index: number, flags: number): Uint8Array {
  return concatBytes(utf8("gdot/backup/chunk/v1"), headerHash, u32(index), new Uint8Array([flags & 0xff]));
}

function footerAad(headerHash: Uint8Array): Uint8Array {
  return concatBytes(utf8("gdot/backup/footer/v1"), headerHash);
}

/** Deflate only when it pays (media chunks are already encrypted and do not compress). */
function maybeCompress(plain: Uint8Array): Uint8Array | null {
  const probe = deflateSync(plain.subarray(0, Math.min(plain.length, 64 * 1024)), { level: 1 });
  if (probe.length > Math.min(plain.length, 64 * 1024) * 0.9) return null;
  const z = deflateSync(plain, { level: 6 });
  return z.length < plain.length * 0.95 ? z : null;
}

export function sealChunk(keys: BackupKeys, headerHash: Uint8Array, np: Uint8Array, index: number, plain: Uint8Array, last: boolean): { flags: number; ct: Uint8Array } {
  if (index >= BACKUP_FOOTER_INDEX) throw new BackupError("CORRUPT", "too many chunks");
  const z = maybeCompress(plain);
  const flags = (z ? FLAG_COMPRESSED : 0) | (last ? FLAG_LAST : 0);
  const ct = aes256GcmEncrypt(keys.chunk, chunkNonce(np, index), z ?? plain, chunkAad(headerHash, index, flags));
  return { flags, ct };
}

/** Authenticates and returns exactly chunkBytes of plaintext. */
export function openChunk(keys: BackupKeys, headerHash: Uint8Array, np: Uint8Array, index: number, flags: number, ct: Uint8Array, chunkBytes: number): Uint8Array {
  if ((flags & ~(FLAG_COMPRESSED | FLAG_LAST)) !== 0) throw new BackupError("CORRUPT", "unknown chunk flags");
  let body: Uint8Array;
  try {
    body = aes256GcmDecrypt(keys.chunk, chunkNonce(np, index), ct, chunkAad(headerHash, index, flags));
  } catch {
    throw new BackupError("CORRUPT", "A part of the backup was changed or damaged.");
  }
  if (!(flags & FLAG_COMPRESSED)) {
    if (body.length !== chunkBytes) throw new BackupError("CORRUPT", "bad chunk size");
    return body;
  }
  let out: Uint8Array;
  try {
    out = inflateSync(body, { out: new Uint8Array(chunkBytes) });
  } catch {
    throw new BackupError("CORRUPT", "A part of the backup cannot be unpacked.");
  }
  if (out.length !== chunkBytes) throw new BackupError("CORRUPT", "bad chunk size");
  return out;
}

export type BackupCounts = Record<string, number>;
export type BackupFooter = { n: number; counts: BackupCounts; h: Uint8Array; c: Uint8Array };

export function commitOf(keys: BackupKeys, headerHash: Uint8Array, n: number, plainHash: Uint8Array): Uint8Array {
  return fastHmacSha256(keys.commit, concatBytes(utf8("gdot/backup/commit/v1"), headerHash, u32(n), plainHash));
}

export function sealFooter(keys: BackupKeys, headerHash: Uint8Array, np: Uint8Array, f: { n: number; counts: BackupCounts; h: Uint8Array }): Uint8Array {
  const c = commitOf(keys, headerHash, f.n, f.h);
  const body = utf8(JSON.stringify({ n: f.n, counts: f.counts, h: bytesToBase64(f.h), c: bytesToBase64(c) }));
  return aes256GcmEncrypt(keys.footer, chunkNonce(np, BACKUP_FOOTER_INDEX), body, footerAad(headerHash));
}

export function openFooter(keys: BackupKeys, headerHash: Uint8Array, np: Uint8Array, ct: Uint8Array): BackupFooter {
  let body: Uint8Array;
  try {
    body = aes256GcmDecrypt(keys.footer, chunkNonce(np, BACKUP_FOOTER_INDEX), ct, footerAad(headerHash));
  } catch {
    throw new BackupError("CORRUPT", "The end of the backup was changed or damaged.");
  }
  let o: { n?: unknown; counts?: unknown; h?: unknown; c?: unknown };
  try {
    o = JSON.parse(new TextDecoder().decode(body)) as typeof o;
  } catch {
    throw new BackupError("CORRUPT", "The end of the backup cannot be read.");
  }
  if (typeof o.n !== "number" || !Number.isInteger(o.n) || o.n < 1 || !b64len(o.h, 32) || !b64len(o.c, 32) || !o.counts || typeof o.counts !== "object") {
    throw new BackupError("CORRUPT", "The end of the backup is not valid.");
  }
  const counts: BackupCounts = {};
  for (const [k, v] of Object.entries(o.counts as Record<string, unknown>)) if (typeof v === "number" && Number.isFinite(v)) counts[k] = v;
  return { n: o.n, counts, h: base64ToBytes(o.h as string), c: base64ToBytes(o.c as string) };
}

/**
 * Streaming backup chunk encryption helper: reads an AsyncIterable of fixed-size plaintext chunks,
 * holds at most one chunk in memory at a time, hashes plaintext incrementally via fast-crypto, and
 * emits authenticated chunks + a final footer committing to (totalChunks, plainHash).
 */
export type SealedBackupStreamItem =
  | { kind: "chunk"; index: number; flags: number; ct: Uint8Array }
  | { kind: "footer"; totalChunks: number; ct: Uint8Array };

export async function* encryptBackupChunkStream(params: {
  keys: BackupKeys;
  headerHash: Uint8Array;
  np: Uint8Array;
  counts: BackupCounts;
  chunks: AsyncIterable<Uint8Array>;
}): AsyncGenerator<SealedBackupStreamItem> {
  const hasher = createFastSha256();
  let pending: Uint8Array | null = null;
  let index = 0;

  for await (const chunk of params.chunks) {
    if (pending !== null) {
      hasher.update(pending);
      const { flags, ct } = sealChunk(params.keys, params.headerHash, params.np, index, pending, false);
      yield { kind: "chunk", index, flags, ct };
      index++;
    }
    pending = chunk;
  }

  if (pending === null) {
    throw new BackupError("CORRUPT", "empty backup stream");
  }
  hasher.update(pending);
  const { flags, ct } = sealChunk(params.keys, params.headerHash, params.np, index, pending, true);
  yield { kind: "chunk", index, flags, ct };
  index++;
  pending = null;

  const footerCt = sealFooter(params.keys, params.headerHash, params.np, {
    n: index,
    counts: params.counts,
    h: hasher.digest(),
  });
  yield { kind: "footer", totalChunks: index, ct: footerCt };
}

/**
 * Streaming backup chunk decryption helper: authenticates every chunk in strict order with index
 * and FLAG_LAST in AAD, verifies the footer's total chunk count, plaintext SHA-256, and commit
 * MAC, and rejects reordered, duplicated, truncated, or trailing items while keeping one chunk live.
 */
export async function* decryptBackupChunkStream(params: {
  keys: BackupKeys;
  headerHash: Uint8Array;
  np: Uint8Array;
  chunkBytes: number;
  items: AsyncIterable<SealedBackupStreamItem>;
}): AsyncGenerator<Uint8Array> {
  const hasher = createFastSha256();
  let index = 0;
  let sawLast = false;
  let sawFooter = false;

  for await (const item of params.items) {
    if (sawFooter) {
      throw new BackupError("CORRUPT", "Unexpected data after backup footer.");
    }
    if (item.kind === "chunk") {
      if (sawLast) throw new BackupError("CORRUPT", "Unexpected chunk after final chunk.");
      if (item.index !== index) throw new BackupError("CORRUPT", "Backup chunk order mismatch.");
      const plain = openChunk(params.keys, params.headerHash, params.np, index, item.flags, item.ct, params.chunkBytes);
      hasher.update(plain);
      if ((item.flags & FLAG_LAST) !== 0) sawLast = true;
      index++;
      yield plain;
    } else {
      if (!sawLast) throw new BackupError("TRUNCATED", "Backup footer arrived before final chunk.");
      const footer = openFooter(params.keys, params.headerHash, params.np, item.ct);
      if (footer.n !== index) throw new BackupError("CORRUPT", "Backup chunk count mismatch.");
      const digest = hasher.digest();
      if (!macEqual(digest, footer.h)) throw new BackupError("CORRUPT", "Backup plaintext digest mismatch.");
      const expectedCommit = commitOf(params.keys, params.headerHash, footer.n, digest);
      if (!macEqual(expectedCommit, footer.c)) throw new BackupError("CORRUPT", "Backup commit MAC mismatch.");
      sawFooter = true;
    }
  }

  if (!sawFooter) {
    throw new BackupError("TRUNCATED", "Backup stream ended without footer.");
  }
}
