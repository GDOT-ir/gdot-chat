/**
 * Phase 3 round 3 — backup file crypto and format: key schedule, KDF floors, nonce / AAD binding,
 * compression, and every tamper / truncation case the reader must refuse. Fresh keys and data per
 * test; a fast stand-in KDF except where the real Argon2id is the point.
 */
import { randomBytes, randomUUID } from "node:crypto";

import { gcm } from "@noble/ciphers/aes.js";
import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha256";
import { describe, expect, it, vi } from "vitest";

import {
  accountTag,
  BACKUP_CHUNK_BYTES,
  BACKUP_FOOTER_INDEX,
  BACKUP_KDF_FLOOR,
  BackupError,
  chunkAad,
  chunkNonce,
  deriveBackupKeys,
  encodeHeader,
  headerMac,
  newHeader,
  openChunk,
  parseHeader,
  sealChunk,
  validateKdf,
  type BackupKdfFn,
} from "@/lib/backup/backup-crypto";
import { BackupFileReader, BackupFileWriter, readBackupHeader } from "@/lib/backup/backup-format";
import { base64ToBytes } from "@/lib/crypto/encoding";
import { deriveArgon2idNoble } from "@/lib/crypto/pin-argon2";
import type { ArchiveRecord } from "@/lib/history/history-archive";
import { concatBytes, utf8 } from "@/lib/identity/bytes";
import { MemoryRandomAccessFile } from "@/lib/media/random-access-file";

const fastKdf: BackupKdfFn = async (pw, salt, k) => sha256(concatBytes(pw, salt, utf8(String(k.m) + "/" + k.t + "/" + k.p)));
const rnd = (n: number) => new Uint8Array(randomBytes(n));

async function writeFile(records: ArchiveRecord[], o: { passphrase?: string; accountId?: string; serverId?: string; kdf?: BackupKdfFn } = {}) {
  const parts: Uint8Array[] = [];
  const w = await BackupFileWriter.create({
    sink: { write: async (b) => void parts.push(b.slice()) },
    passphrase: o.passphrase ?? "correct horse battery staple",
    accountId: o.accountId ?? "acct-" + randomUUID(),
    serverId: o.serverId ?? "srv-" + randomUUID(),
    app: "test",
    now: Date.now(),
    deriveFn: o.kdf ?? fastKdf,
  });
  for (const r of records) await w.push(r);
  const res = await w.finish({ messages: records.length });
  return { header: w.header, ...res, bytes: concatBytes(...parts) };
}

async function readAll(bytes: Uint8Array, o: { passphrase?: string; accountId?: string | null; kdf?: BackupKdfFn } = {}) {
  const r = await BackupFileReader.open(new MemoryRandomAccessFile(bytes.slice()), o.passphrase ?? "correct horse battery staple", { accountId: o.accountId ?? null, deriveFn: o.kdf ?? fastKdf });
  const out: ArchiveRecord[] = [];
  try {
    for await (const x of r.records()) out.push(x);
  } finally {
    r.close();
  }
  return { records: out, footer: r.footer };
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "OK";
  } catch (e) {
    return e instanceof BackupError ? e.code : "OTHER:" + (e as Error).message;
  }
}

function sampleRecords(bigBytes = 0): ArchiveRecord[] {
  const conv = randomUUID();
  const recs: ArchiveRecord[] = [
    { k: "ext", t: 16, v: { acct: "a", dev: "d", at: 1, app: "t" } },
    { k: "conv", v: { id: conv, peer: randomUUID(), name: "bob", pdev: "x" } },
  ];
  for (let i = 0; i < 50; i++) recs.push({ k: "msg", v: { conv, g: false, cid: randomUUID(), dir: "incoming", kind: "text", text: "hello " + i + " " + "x".repeat(i * 10), st: "delivered", sdev: "d", at: 1000 + i } });
  if (bigBytes > 0) recs.push({ k: "attdata", index: 0, bytes: rnd(bigBytes) });
  return recs;
}

/** Frame boundaries of a file: [offset, type, len] for every frame. */
async function frames(bytes: Uint8Array) {
  const info = await readBackupHeader(new MemoryRandomAccessFile(bytes.slice()));
  const out: { at: number; type: number; len: number }[] = [];
  let p = info.offset;
  while (p < bytes.length) {
    const len = new DataView(bytes.buffer, bytes.byteOffset + p + 1, 4).getUint32(0);
    out.push({ at: p, type: bytes[p]!, len });
    p += 5 + len;
  }
  return { info, frames: out };
}

describe("backup key schedule and header", () => {
  it("derives four different sub-keys with HKDF labels bound to the backup id (real Argon2id at the floor)", async () => {
    const h = newHeader({ accountId: "acct", serverId: "srv-1", app: "t", now: 1, kdf: BACKUP_KDF_FLOOR });
    const keys = await deriveBackupKeys(" pass\u00A0phrase test ", h, (pw, salt, k) => Promise.resolve(deriveArgon2idNoble(pw, salt, { ...k, dkLen: 32 })));
    const master = deriveArgon2idNoble(utf8("pass phrase test"), base64ToBytes(h.kdf.salt), { ...BACKUP_KDF_FLOOR, dkLen: 32 });
    const id = base64ToBytes(h.id);
    for (const x of ["header", "chunk", "footer", "commit"] as const) {
      expect(keys[x]).toEqual(hkdf(sha256, master, undefined, concatBytes(utf8("gdot/backup/" + x + "/v1"), id), 32));
    }
    expect(new Set([keys.header, keys.chunk, keys.footer, keys.commit].map((k) => Buffer.from(k).toString("hex"))).size).toBe(4);
  }, 60_000);

  it("refuses KDF settings below the floor or above the maximum BEFORE deriving", async () => {
    const kdf = vi.fn(fastKdf);
    for (const bad of [{ m: 16 * 1024, t: 3, p: 1 }, { m: 64 * 1024, t: 2, p: 1 }, { m: 512 * 1024, t: 3, p: 1 }, { m: 64 * 1024, t: 11, p: 1 }, { m: 64 * 1024, t: 3, p: 0 }, { m: 64 * 1024, t: 3, p: 5 }, { m: 65536.5, t: 3, p: 1 }]) {
      expect(() => validateKdf({ alg: "argon2id", ...bad })).toThrow(BackupError);
      const h = newHeader({ accountId: "a", serverId: "srv-1", app: "t", now: 1 });
      const forged = { ...h, kdf: { ...h.kdf, ...bad } };
      expect(await code(deriveBackupKeys("x", forged, kdf))).toBe("BAD_PARAMS");
    }
    expect(() => validateKdf({ alg: "argon2i", m: 65536, t: 3, p: 1 })).toThrow(BackupError);
    expect(kdf).not.toHaveBeenCalled();
  });

  it("header is canonical, strictly parsed, and new for every file (salt, id, nonce prefix)", () => {
    const a = newHeader({ accountId: "a", serverId: "srv-1", app: "t", now: 5 });
    const b = newHeader({ accountId: "a", serverId: "srv-1", app: "t", now: 5 });
    expect(a.kdf.salt).not.toBe(b.kdf.salt);
    expect(a.id).not.toBe(b.id);
    expect(a.np).not.toBe(b.np);
    expect(parseHeader(encodeHeader(a))).toEqual(a);
    // Not canonical (spaces) → refused.
    const spaced = utf8(JSON.stringify(JSON.parse(new TextDecoder().decode(encodeHeader(a))), null, 1));
    expect(() => parseHeader(spaced)).toThrow(BackupError);
    expect(() => parseHeader(encodeHeader({ ...a, format: 4 }))).toThrow(/newer version/);
    expect(() => parseHeader(encodeHeader({ ...a, format: 2 }))).toThrow(/older unsupported/);
    expect(() => parseHeader(encodeHeader({ ...a, format: 1 }))).toThrow(/older unsupported/);
    expect(() => parseHeader(encodeHeader({ ...a, chunk: 4096 }))).toThrow(BackupError);
    // The account is not stored in clear, only a tag.
    expect(new TextDecoder().decode(encodeHeader(newHeader({ accountId: "alice-account-id", serverId: "srv-1", app: "t", now: 1 })))).not.toContain("alice-account-id");
    expect(accountTag("x")).not.toBe(accountTag("y"));
  });
});

describe("chunk sealing", () => {
  it("nonce = prefix || index: unique per chunk, the footer index is reserved", () => {
    const np = rnd(8);
    const seen = new Set<string>();
    for (let i = 0; i < 2000; i++) seen.add(Buffer.from(chunkNonce(np, i)).toString("hex"));
    expect(seen.size).toBe(2000);
    expect(Buffer.from(chunkNonce(np, BACKUP_FOOTER_INDEX)).toString("hex").endsWith("ffffffff")).toBe(true);
    const keys = { header: rnd(32), chunk: rnd(32), footer: rnd(32), commit: rnd(32) };
    expect(() => sealChunk(keys, rnd(32), np, BACKUP_FOOTER_INDEX, new Uint8Array(BACKUP_CHUNK_BYTES), true)).toThrow(BackupError);
  });

  it("a chunk only opens at its own index, with its own flags, under its own header", () => {
    const keys = { header: rnd(32), chunk: rnd(32), footer: rnd(32), commit: rnd(32) };
    const hh = rnd(32);
    const np = rnd(8);
    const plain = rnd(BACKUP_CHUNK_BYTES);
    const { flags, ct } = sealChunk(keys, hh, np, 3, plain, false);
    expect(openChunk(keys, hh, np, 3, flags, ct, BACKUP_CHUNK_BYTES)).toEqual(plain);
    expect(() => openChunk(keys, hh, np, 4, flags, ct, BACKUP_CHUNK_BYTES)).toThrow(BackupError);
    expect(() => openChunk(keys, hh, np, 3, flags | 2, ct, BACKUP_CHUNK_BYTES)).toThrow(BackupError);
    expect(() => openChunk(keys, rnd(32), np, 3, flags, ct, BACKUP_CHUNK_BYTES)).toThrow(BackupError);
    expect(() => openChunk(keys, hh, np, 3, flags | 8, ct, BACKUP_CHUNK_BYTES)).toThrow(/flags/);
    // AAD layout is exactly label || headerHash || u32 index || flags.
    expect(chunkAad(hh, 1, 3)).toEqual(concatBytes(utf8("gdot/backup/chunk/v1"), hh, new Uint8Array([0, 0, 0, 1, 3])));
  });

  it("compresses text-like chunks and leaves random ones alone; a compressed chunk that inflates to the wrong size is refused", () => {
    const keys = { header: rnd(32), chunk: rnd(32), footer: rnd(32), commit: rnd(32) };
    const hh = rnd(32);
    const np = rnd(8);
    const text = new Uint8Array(BACKUP_CHUNK_BYTES).map((_, i) => 97 + (i % 7));
    const a = sealChunk(keys, hh, np, 0, text, false);
    expect(a.flags & 1).toBe(1);
    expect(a.ct.length).toBeLessThan(BACKUP_CHUNK_BYTES / 10);
    expect(openChunk(keys, hh, np, 0, a.flags, a.ct, BACKUP_CHUNK_BYTES)).toEqual(text);
    const b = sealChunk(keys, hh, np, 1, rnd(BACKUP_CHUNK_BYTES), false);
    expect(b.flags & 1).toBe(0);
    // A validly sealed but too-short compressed body (built with the key) is still refused.
    const short = gcm(keys.chunk, chunkNonce(np, 2), chunkAad(hh, 2, 1)).encrypt(new Uint8Array([3, 0]));
    expect(() => openChunk(keys, hh, np, 2, 1, short, BACKUP_CHUNK_BYTES)).toThrow(BackupError);
  });
});

describe("backup file", { timeout: 60_000 }, () => {
  it("round-trips records across several 1 MiB chunks and the footer counts them", async () => {
    const recs = sampleRecords(2_500_000);
    const f = await writeFile(recs);
    expect(f.chunks).toBeGreaterThanOrEqual(3);
    const back = await readAll(f.bytes);
    expect(back.records.length).toBe(recs.length);
    const big = (x: ArchiveRecord | undefined) => (x && x.k === "attdata" ? Buffer.from(sha256(x.bytes)).toString("hex") : null);
    expect(big(back.records.at(-1))).toBe(big(recs.at(-1)));
    expect(back.records.slice(0, -1)).toEqual(recs.slice(0, -1));
    expect(back.footer?.n).toBe(f.chunks);
    expect(back.footer?.counts.messages).toBe(recs.length);
  }, 60_000);

  it("wrong passphrase → WRONG_PASSPHRASE; another account → WRONG_ACCOUNT before any key derivation", async () => {
    const f = await writeFile(sampleRecords(), { accountId: "acct-1" });
    expect(await code(readAll(f.bytes, { passphrase: "not the passphrase" }))).toBe("WRONG_PASSPHRASE");
    const kdf = vi.fn(fastKdf);
    expect(await code(readAll(f.bytes, { accountId: "acct-2", kdf }))).toBe("WRONG_ACCOUNT");
    expect(kdf).not.toHaveBeenCalled();
    expect((await readAll(f.bytes, { accountId: "acct-1" })).records.length).toBeGreaterThan(0);
  });

  it("a header asking for weak KDF settings is refused before deriving, even with a matching MAC", async () => {
    const f = await writeFile(sampleRecords());
    const { info } = await frames(f.bytes);
    const weak = encodeHeader({ ...info.header, kdf: { ...info.header.kdf, m: 8 * 1024 } });
    const kdf = vi.fn(fastKdf);
    const keys = await deriveBackupKeys("correct horse battery staple", { ...info.header }, fastKdf);
    const forged = concatBytes(utf8("GDOTBK01"), new Uint8Array([0, 0, weak.length >> 8, weak.length & 255]), weak, headerMac(keys, weak), f.bytes.subarray(info.offset));
    expect(await code(readAll(forged, { kdf }))).toBe("BAD_PARAMS");
    expect(kdf).not.toHaveBeenCalled();
  });

  it("not a backup / newer format are explained", async () => {
    expect(await code(readAll(utf8("hello this is not a backup file at all")))).toBe("NOT_A_BACKUP");
    const f = await writeFile(sampleRecords());
    const v2 = f.bytes.slice();
    v2[7] = "2".charCodeAt(0);
    expect(await code(readAll(v2))).toBe("UNSUPPORTED_VERSION");
  });

  it("any flipped byte anywhere is refused", async () => {
    const f = await writeFile(sampleRecords(1_200_000));
    const n = f.bytes.length;
    const spots = [10, 14, 40, Math.floor(n * 0.1), Math.floor(n * 0.5), Math.floor(n * 0.9), n - 40, n - 1];
    for (const at of spots) {
      const b = f.bytes.slice();
      b[at] = b[at]! ^ 0x01;
      expect(await code(readAll(b)), "byte " + at).not.toBe("OK");
    }
  });

  it("truncation anywhere is refused (including cutting exactly at a frame boundary or dropping the footer)", async () => {
    const f = await writeFile(sampleRecords(2_200_000));
    const { frames: fr } = await frames(f.bytes);
    const cuts = [20, fr[0]!.at, fr[0]!.at + 3, fr[1]!.at, fr[fr.length - 1]!.at, f.bytes.length - 1, Math.floor(f.bytes.length / 2)];
    for (const c of cuts) {
      const res = await code(readAll(f.bytes.slice(0, c)));
      expect(["TRUNCATED", "CORRUPT", "NOT_A_BACKUP"], "cut at " + c).toContain(res);
    }
    // Drop the last data chunk but keep the footer: the footer cannot follow a non-last chunk.
    const last = fr[fr.length - 2]!;
    const dropped = concatBytes(f.bytes.subarray(0, last.at), f.bytes.subarray(fr[fr.length - 1]!.at));
    expect(["TRUNCATED", "CORRUPT"]).toContain(await code(readAll(dropped)));
  });

  it("chunks swapped, repeated, or spliced in from another backup are refused; extra bytes after the footer too", async () => {
    const f = await writeFile(sampleRecords(2_200_000));
    const { frames: fr } = await frames(f.bytes);
    const part = (i: number) => f.bytes.subarray(fr[i]!.at, fr[i]!.at + 5 + fr[i]!.len);
    const head = f.bytes.subarray(0, fr[0]!.at);
    const swapped = concatBytes(head, part(1), part(0), ...fr.slice(2).map((_, i) => part(i + 2)));
    expect(await code(readAll(swapped))).toBe("CORRUPT");
    const repeated = concatBytes(head, part(0), part(0), ...fr.slice(1).map((_, i) => part(i + 1)));
    expect(await code(readAll(repeated))).toBe("CORRUPT");
    const other = await writeFile(sampleRecords(2_200_000));
    const ofr = (await frames(other.bytes)).frames;
    const spliced = concatBytes(head, other.bytes.subarray(ofr[0]!.at, ofr[0]!.at + 5 + ofr[0]!.len), ...fr.slice(1).map((_, i) => part(i + 1)));
    expect(await code(readAll(spliced))).toBe("CORRUPT");
    expect(await code(readAll(concatBytes(f.bytes, new Uint8Array([0]))))).not.toBe("OK");
    expect((await readAll(f.bytes)).records.length).toBeGreaterThan(0);
  });

  it("the plaintext of a file never contains message text", async () => {
    const secret = "very-secret-message-" + randomUUID();
    const recs = sampleRecords();
    recs.push({ k: "msg", v: { conv: "c", g: false, cid: randomUUID(), dir: "outgoing", kind: "text", text: secret, st: "sent", sdev: "d", at: 5 } });
    const f = await writeFile(recs);
    expect(Buffer.from(f.bytes).toString("latin1")).not.toContain(secret);
  });
});
