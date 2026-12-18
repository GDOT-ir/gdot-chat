/**
 * Phase 3 round 3 — writing and reading the .gdotbackup file.
 *
 *   "GDOTBK01" | u32be headerLen | header (canonical JSON, plaintext but authenticated) | headerMac (32)
 *   then frames:  u8 type | u32be len | body
 *     type 1 (chunk):  u8 flags | AES-GCM ciphertext of exactly 1 MiB of record stream (maybe deflated)
 *     type 2 (footer): AES-GCM ciphertext of { n, counts, h, c } — must be the last bytes of the file
 *
 * The record stream inside the chunks is the Round 1b archive framing (lib/history/history-archive)
 * plus extension records 16–31 for backup-only data. A reader authenticates every chunk, checks the
 * chunk order, that exactly one chunk carries the "last" flag and is followed by the footer, that
 * the footer's chunk count, plaintext hash and commitment match, and that nothing follows it. A
 * file cut anywhere, chunks swapped / dropped / repeated, or a chunk from another backup all fail.
 */
import { sha256 } from "@noble/hashes/sha256";

import { ArchiveReader, ArchiveWriter, type ArchiveRecord } from "@/lib/history/history-archive";
import { bytesEqual, concatBytes } from "@/lib/identity/bytes";
import { base64ToBytes } from "@/lib/crypto/encoding";
import type { RandomAccessFile } from "@/lib/media/random-access-file";

import {
  accountTag,
  checkBackupServer,
  BACKUP_CHUNK_BYTES,
  BACKUP_MAGIC,
  BACKUP_MAX_FOOTER_BYTES,
  BACKUP_MAX_HEADER_BYTES,
  BACKUP_TAG_BYTES,
  BackupError,
  commitOf,
  deriveBackupKeys,
  encodeHeader,
  FLAG_LAST,
  headerMac,
  macEqual,
  newHeader,
  openChunk,
  openFooter,
  parseHeader,
  sealChunk,
  sealFooter,
  wipeKeys,
  type BackupCounts,
  type BackupFooter,
  type BackupHeader,
  type BackupKdfFn,
  type BackupKdfParams,
  type BackupKeys,
} from "./backup-crypto";

export const FRAME_CHUNK = 1;
export const FRAME_FOOTER = 2;
const MAC_BYTES = 32;

export type BackupSink = { write(bytes: Uint8Array): Promise<void> };

const u32 = (n: number) => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0);
  return b;
};
const readU32 = (b: Uint8Array, o = 0) => new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(o);

function frame(type: number, body: Uint8Array): Uint8Array {
  return concatBytes(new Uint8Array([type]), u32(body.length), body);
}

export class BackupFileWriter {
  private readonly archive = new ArchiveWriter(BACKUP_CHUNK_BYTES);
  private pending: Uint8Array | null = null;
  private index = 0;
  private readonly hash = sha256.create();
  private done = false;
  bytesWritten = 0;

  private constructor(
    private readonly sink: BackupSink,
    private readonly keys: BackupKeys,
    readonly header: BackupHeader,
    private readonly headerHash: Uint8Array,
    private readonly np: Uint8Array,
  ) {}

  static async create(o: {
    sink: BackupSink;
    passphrase: string;
    accountId: string;
    /** Round 4: the server this backup belongs to (its stable id). */
    serverId: string;
    app: string;
    now: number;
    kdf?: BackupKdfParams;
    deriveFn?: BackupKdfFn;
  }): Promise<BackupFileWriter> {
    const header = newHeader({ accountId: o.accountId, serverId: o.serverId, app: o.app, now: o.now, kdf: o.kdf });
    const hb = encodeHeader(header);
    const keys = await deriveBackupKeys(o.passphrase, header, o.deriveFn);
    const w = new BackupFileWriter(o.sink, keys, header, sha256(hb), base64ToBytes(header.np));
    await w.out(concatBytes(BACKUP_MAGIC, u32(hb.length), hb, headerMac(keys, hb)));
    return w;
  }

  get chunks(): number {
    return this.index;
  }

  private async out(b: Uint8Array) {
    await this.sink.write(b);
    this.bytesWritten += b.length;
  }

  private async writeChunk(plain: Uint8Array, last: boolean) {
    this.hash.update(plain);
    const { flags, ct } = sealChunk(this.keys, this.headerHash, this.np, this.index, plain, last);
    this.index++;
    await this.out(frame(FRAME_CHUNK, concatBytes(new Uint8Array([flags]), ct)));
  }

  /** Hold one chunk back so the final one can carry the "last" flag. */
  private async emit(c: Uint8Array) {
    if (this.pending) await this.writeChunk(this.pending, false);
    this.pending = c;
  }

  async push(r: ArchiveRecord): Promise<void> {
    if (this.done) throw new BackupError("CORRUPT", "backup already finished");
    for (const c of this.archive.push(r)) await this.emit(c);
  }

  async finish(counts: BackupCounts): Promise<{ chunks: number; bytes: number }> {
    if (this.done) throw new BackupError("CORRUPT", "backup already finished");
    try {
      for (const c of this.archive.flush()) await this.emit(c);
      if (!this.pending) throw new BackupError("CORRUPT", "empty backup");
      await this.writeChunk(this.pending, true);
      this.pending = null;
      const footer = sealFooter(this.keys, this.headerHash, this.np, { n: this.index, counts, h: this.hash.digest() });
      await this.out(frame(FRAME_FOOTER, footer));
      return { chunks: this.index, bytes: this.bytesWritten };
    } finally {
      this.done = true;
      wipeKeys(this.keys);
    }
  }

  abort(): void {
    this.done = true;
    wipeKeys(this.keys);
  }
}

export type BackupHeaderInfo = { header: BackupHeader; headerBytes: Uint8Array; mac: Uint8Array; offset: number };

/** Reads and checks the plaintext header (no passphrase needed). */
export async function readBackupHeader(file: RandomAccessFile): Promise<BackupHeaderInfo> {
  if (file.size < BACKUP_MAGIC.length + 4) throw new BackupError("NOT_A_BACKUP", "This is not a chat backup file.");
  const head = await file.read(0, BACKUP_MAGIC.length + 4);
  if (!bytesEqual(head.subarray(0, BACKUP_MAGIC.length), BACKUP_MAGIC)) {
    // Same family, newer format → explain instead of "not a backup".
    const s = new TextDecoder().decode(head.subarray(0, 6));
    if (s === "GDOTBK") throw new BackupError("UNSUPPORTED_VERSION", "This backup was made by a newer version of the app.");
    throw new BackupError("NOT_A_BACKUP", "This is not a chat backup file.");
  }
  const len = readU32(head, BACKUP_MAGIC.length);
  if (len < 2 || len > BACKUP_MAX_HEADER_BYTES) throw new BackupError("CORRUPT", "The backup header is not valid.");
  const start = BACKUP_MAGIC.length + 4;
  if (file.size < start + len + MAC_BYTES) throw new BackupError("TRUNCATED", "The backup file is incomplete.");
  const headerBytes = await file.read(start, len);
  const header = parseHeader(headerBytes);
  const mac = await file.read(start + len, MAC_BYTES);
  return { header, headerBytes, mac, offset: start + len + MAC_BYTES };
}

export class BackupFileReader {
  footer: BackupFooter | null = null;
  chunksRead = 0;
  private closed = false;

  private constructor(
    private readonly file: RandomAccessFile,
    readonly info: BackupHeaderInfo,
    private readonly keys: BackupKeys,
  ) {}

  /**
   * Header checks, then (if accountId is given) the account check and (if server is given) the
   * server check — all before the slow key derivation — then the passphrase check against the
   * header MAC. Round 4: a format-2 file opens only on its own server; a format-1 file (made
   * before server profiles) only on the default server, where every old backup came from.
   */
  static async open(
    file: RandomAccessFile,
    passphrase: string,
    o: { accountId?: string | null; server?: { serverId: string | null; isDefault: boolean } | null; deriveFn?: BackupKdfFn } = {},
  ): Promise<BackupFileReader> {
    const info = await readBackupHeader(file);
    if (o.accountId && info.header.acct !== accountTag(o.accountId)) {
      throw new BackupError("WRONG_ACCOUNT", "This backup belongs to another account.");
    }
    if (o.server) checkBackupServer(info.header, o.server);
    const keys = await deriveBackupKeys(passphrase, info.header, o.deriveFn);
    if (!macEqual(headerMac(keys, info.headerBytes), info.mac)) {
      wipeKeys(keys);
      throw new BackupError("WRONG_PASSPHRASE", "The passphrase is not correct.");
    }
    return new BackupFileReader(file, info, keys);
  }

  /**
   * Every record, in order. Throws (CORRUPT / TRUNCATED) as soon as something does not verify;
   * the footer checks run after the last chunk, so the caller must not treat the data as complete
   * until the generator finished without an error.
   */
  async *records(o: { isCancelled?: () => boolean } = {}): AsyncGenerator<ArchiveRecord> {
    if (this.closed) throw new BackupError("CORRUPT", "reader closed");
    const { header, headerBytes } = this.info;
    const hh = sha256(headerBytes);
    const np = base64ToBytes(header.np);
    const reader = new ArchiveReader({ allowExtensions: true });
    const hash = sha256.create();
    let pos = this.info.offset;
    let index = 0;
    let sawLast = false;
    this.footer = null;
    this.chunksRead = 0;
    for (;;) {
      if (o.isCancelled?.()) throw new BackupError("CANCELLED", "Cancelled.");
      if (pos + 5 > this.file.size) throw new BackupError("TRUNCATED", "The backup file is incomplete.");
      const fh = await this.file.read(pos, 5);
      const type = fh[0]!;
      const len = readU32(fh, 1);
      pos += 5;
      if (type === FRAME_CHUNK) {
        if (sawLast) throw new BackupError("CORRUPT", "The backup has data after its last part.");
        if (len < 1 + BACKUP_TAG_BYTES || len > 1 + header.chunk + BACKUP_TAG_BYTES) throw new BackupError("CORRUPT", "A part of the backup has a bad size.");
        if (pos + len > this.file.size) throw new BackupError("TRUNCATED", "The backup file is incomplete.");
        const body = await this.file.read(pos, len);
        pos += len;
        const flags = body[0]!;
        const plain = openChunk(this.keys, hh, np, index, flags, body.subarray(1), header.chunk);
        index++;
        this.chunksRead = index;
        hash.update(plain);
        if (flags & FLAG_LAST) sawLast = true;
        for (const r of reader.feed(plain)) yield r;
      } else if (type === FRAME_FOOTER) {
        if (!sawLast) throw new BackupError("TRUNCATED", "The backup file is incomplete.");
        if (len < BACKUP_TAG_BYTES || len > BACKUP_MAX_FOOTER_BYTES) throw new BackupError("CORRUPT", "The end of the backup has a bad size.");
        if (pos + len > this.file.size) throw new BackupError("TRUNCATED", "The backup file is incomplete.");
        const f = openFooter(this.keys, hh, np, await this.file.read(pos, len));
        pos += len;
        if (pos !== this.file.size) throw new BackupError("CORRUPT", "The backup has extra data at the end.");
        if (f.n !== index) throw new BackupError("TRUNCATED", "Parts of the backup are missing.");
        const h = hash.digest();
        if (!bytesEqual(h, f.h)) throw new BackupError("CORRUPT", "The backup content does not match its checksum.");
        if (!macEqual(commitOf(this.keys, hh, f.n, h), f.c)) throw new BackupError("CORRUPT", "The backup content does not match its seal.");
        try {
          reader.endSegment();
        } catch {
          throw new BackupError("CORRUPT", "The backup ends inside a record.");
        }
        this.footer = f;
        return;
      } else {
        throw new BackupError(pos - 5 >= this.file.size ? "TRUNCATED" : "CORRUPT", "The backup file is damaged.");
      }
    }
  }

  close(): void {
    this.closed = true;
    wipeKeys(this.keys);
  }
}
