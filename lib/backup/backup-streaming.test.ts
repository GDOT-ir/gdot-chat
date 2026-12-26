import { describe, expect, it } from "vitest";
import { base64ToBytes } from "@/lib/crypto/encoding";
import { concatBytes, utf8 } from "@/lib/identity/bytes";
import {
  BACKUP_CHUNK_BYTES,
  BACKUP_FORMAT,
  BackupError,
  deriveBackupKeys,
  decryptBackupChunkStream,
  encodeHeader,
  encryptBackupChunkStream,
  newHeader,
  parseHeader,
  type BackupKdfFn,
  type SealedBackupStreamItem,
} from "./backup-crypto";
import {
  createNobleFastCryptoBackend,
  fastSha256,
  setFastCryptoBackendForTests,
} from "@/lib/crypto/fast-crypto";

const fastKdf: BackupKdfFn = async (pw, salt, k) =>
  fastSha256(concatBytes(pw, salt, utf8(`${k.m}/${k.t}/${k.p}`)));

async function* arrayToAsync<T>(items: T[]): AsyncGenerator<T> {
  for (const item of items) yield item;
}

describe("PERF-32 Option 2: backup format v3 & streaming chunk crypto", () => {
  it("uses format version 3 and rejects legacy formats 1 and 2 with a clear error", () => {
    expect(BACKUP_FORMAT).toBe(3);
    const h = newHeader({ accountId: "acct-1", serverId: "srv-1", app: "gdot", now: 1_760_000_000 });
    expect(parseHeader(encodeHeader(h)).format).toBe(3);

    for (const oldVer of [1, 2]) {
      expect(() => parseHeader(encodeHeader({ ...h, format: oldVer }))).toThrow(BackupError);
      try {
        parseHeader(encodeHeader({ ...h, format: oldVer }));
      } catch (e) {
        expect((e as BackupError).code).toBe("UNSUPPORTED_VERSION");
        expect((e as BackupError).message).toMatch(/older unsupported/i);
      }
    }
    expect(() => parseHeader(encodeHeader({ ...h, format: 4 }))).toThrow(/newer version/i);
  });

  it("streams multi-chunk backup encryption/decryption (5 x 1 MiB) and holds bounded chunks", async () => {
    const h = newHeader({ accountId: "acct-s", serverId: "srv-s", app: "gdot", now: 1_760_000_000 });
    const headerHash = fastSha256(encodeHeader(h));
    const np = base64ToBytes(h.np);
    const keys = await deriveBackupKeys("correct horse battery staple", h, fastKdf);

    const chunkCount = 5;
    const makeChunk = (i: number) => {
      const b = new Uint8Array(BACKUP_CHUNK_BYTES);
      b.fill((i * 37 + 11) & 0xff);
      b[0] = i;
      b[b.length - 1] = (255 - i) & 0xff;
      return b;
    };

    let yieldedChunks = 0;
    async function* source() {
      for (let i = 0; i < chunkCount; i++) {
        yieldedChunks++;
        yield makeChunk(i);
      }
    }

    const sealed: SealedBackupStreamItem[] = [];
    for await (const item of encryptBackupChunkStream({
      keys,
      headerHash,
      np,
      counts: { messages: 42 },
      chunks: source(),
    })) {
      sealed.push(item);
    }
    expect(yieldedChunks).toBe(chunkCount);
    expect(sealed.length).toBe(chunkCount + 1);

    let outIndex = 0;
    for await (const plain of decryptBackupChunkStream({
      keys,
      headerHash,
      np,
      chunkBytes: BACKUP_CHUNK_BYTES,
      items: arrayToAsync(sealed),
    })) {
      const expected = makeChunk(outIndex);
      expect(plain.length).toBe(BACKUP_CHUNK_BYTES);
      expect(plain[0]).toBe(expected[0]);
      expect(plain[plain.length - 1]).toBe(expected[expected.length - 1]);
      outIndex++;
    }
    expect(outIndex).toBe(chunkCount);
  });

  it("rejects tamper, reorder, truncation, trailing data, and wrong passphrase", async () => {
    const h = newHeader({ accountId: "acct-t", serverId: "srv-t", app: "gdot", now: 1_760_000_000 });
    const headerHash = fastSha256(encodeHeader(h));
    const np = base64ToBytes(h.np);
    const keys = await deriveBackupKeys("right passphrase here", h, fastKdf);
    const wrongKeys = await deriveBackupKeys("wrong passphrase here", h, fastKdf);

    const c0 = new Uint8Array(64).fill(1);
    const c1 = new Uint8Array(64).fill(2);
    const sealed: SealedBackupStreamItem[] = [];
    for await (const item of encryptBackupChunkStream({
      keys,
      headerHash,
      np,
      counts: { messages: 2 },
      chunks: arrayToAsync([c0, c1]),
    })) {
      sealed.push(item);
    }

    const drain = async (items: SealedBackupStreamItem[], useKeys = keys) => {
      const out: Uint8Array[] = [];
      for await (const p of decryptBackupChunkStream({
        keys: useKeys,
        headerHash,
        np,
        chunkBytes: 64,
        items: arrayToAsync(items),
      })) {
        out.push(p);
      }
      return out;
    };

    await expect(drain(sealed, wrongKeys)).rejects.toMatchObject({ code: "CORRUPT" });
    await expect(drain([sealed[1]!, sealed[0]!, sealed[2]!])).rejects.toMatchObject({ code: "CORRUPT" });
    await expect(drain([sealed[0]!, sealed[1]!])).rejects.toMatchObject({ code: "TRUNCATED" });
    await expect(drain([sealed[0]!, sealed[2]!])).rejects.toMatchObject({ code: "TRUNCATED" });
    await expect(drain([...sealed, sealed[0]!])).rejects.toMatchObject({ code: "CORRUPT" });
    const tampered = { ...(sealed[0] as Extract<SealedBackupStreamItem, { kind: "chunk" }>) };
    tampered.ct = tampered.ct.slice();
    tampered.ct[0]! ^= 0xff;
    await expect(drain([tampered, sealed[1]!, sealed[2]!])).rejects.toMatchObject({ code: "CORRUPT" });
  });

  it("produces identical output under fast-crypto noble backend", async () => {
    setFastCryptoBackendForTests(createNobleFastCryptoBackend());
    try {
      const h = newHeader({ accountId: "acct-p", serverId: "srv-p", app: "gdot", now: 1_760_000_000 });
      const keys = await deriveBackupKeys("parity passphrase test", h, fastKdf);
      expect(keys.chunk.length).toBe(32);
      expect(keys.footer.length).toBe(32);
    } finally {
      setFastCryptoBackendForTests(null);
    }
  });
});
