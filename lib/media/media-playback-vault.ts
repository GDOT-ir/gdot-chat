/**
 * Registers at-rest .genc attachments with the native streaming decryptor.
 * Durable Documents/gdot-media holds only ciphertext. No plaintext is written
 * to disk; keys are passed to native only for active playback and cleared on lock.
 */
import { bytesToBase64 as defaultBytesToBase64 } from "@/lib/crypto/encoding";
import type { LocalAttachment } from "@/lib/db/types";
import {
  decryptFixedSlotCipherToPlaintext,
  decryptPackedCipherToPlaintext,
  encryptPlaintextToPackedCipher,
  isAtRestUri,
  MEDIA_AT_REST_EXT,
  unwrapLocalFileV1,
  wrapLocalFileV1,
} from "@/lib/media/media-at-rest";
import { detectGencFormat, type GencFormat } from "@/lib/media/genc-range-map";

export type VaultFileAccess = {
  readFileBytes(uri: string): Promise<Uint8Array>;
  writeFileBytes(uri: string, bytes: Uint8Array): Promise<void>;
  deleteFile(uri: string): Promise<void>;
  ensureDir(kind: "durable" | "tmp"): Promise<void>;
  durableUri(attachmentId: string, ext?: string): string;
  tmpUri(attachmentId: string, ext: string): string;
  listDurableFiles(): Promise<string[]>;
  listTmpFiles(): Promise<string[]>;
  wipeTmp(): Promise<number>;
  /**
   * GC-15: write a plaintext temp file named `fileName` (so the share sheet / other app sees the
   * original name) under the temp folder, in a folder of its own per attachment. Wiped on lock.
   */
  writeTmpNamedFile?(attachmentId: string, fileName: string, bytes: Uint8Array): Promise<string>;
  /** GC-15: delete every temp file of one attachment (disappearing messages). */
  deleteTmpForAttachment?(attachmentId: string): Promise<void>;
};

/** Extension of a share copy when the file system cannot keep the original name. */
const SHARE_TMP_EXT = "share";

export type NativePlaybackBridge = {
  registerSession(params: {
    attachmentId: string;
    fileUri: string;
    keyBase64: string;
    noncePrefixBase64: string;
    plainSize: number;
    chunkSize: number;
    chunkCount: number;
    mimeType: string;
    format: "fixed-slot" | "packed";
  }): void;
  unregisterSession(attachmentId: string): void;
  clearAll(): void;
};

export type MediaPlaybackVaultDeps = {
  files: VaultFileAccess;
  native?: NativePlaybackBridge | null;
  /** Encode bytes to standard base64 for native. */
  bytesToBase64?: (bytes: Uint8Array) => string;
  /** P2-02: called when a decrypted share/open temp copy is written on disk. */
  onShareTempCreated?: (uri: string, attachmentId: string) => void | Promise<void>;
};

export class MediaPlaybackVault {
  private readonly registered = new Set<string>();
  private readonly files: VaultFileAccess;
  private readonly native: NativePlaybackBridge | null;
  private readonly bytesToBase64: (bytes: Uint8Array) => string;
  private onShareTempCreated?: (uri: string, attachmentId: string) => void | Promise<void>;

  constructor(deps: MediaPlaybackVaultDeps) {
    this.files = deps.files;
    this.native = deps.native ?? null;
    this.bytesToBase64 = deps.bytesToBase64 ?? defaultBytesToBase64;
    this.onShareTempCreated = deps.onShareTempCreated;
  }

  setOnShareTempCreated(cb?: (uri: string, attachmentId: string) => void | Promise<void>): void {
    this.onShareTempCreated = cb;
  }

  /** Clear native keys/sessions and delete any leftover plaintext temps. */
  async clearOnLock(): Promise<void> {
    this.registered.clear();
    try {
      this.native?.clearAll();
    } catch {
      /* native may be unavailable in tests/web */
    }
    await this.files.wipeTmp();
  }

  /**
   * SEC-04 destructive logout: forget every native session/key, delete every plaintext temp and
   * every durable media file (Documents/gdot-media: .genc ciphertext and any legacy plain files).
   * Returns the number of durable files deleted. Best-effort per file; throws if any survive.
   */
  async wipeAll(): Promise<number> {
    await this.clearOnLock();
    let deleted = 0;
    for (const uri of await this.files.listDurableFiles()) {
      try {
        await this.files.deleteFile(uri);
        deleted++;
      } catch {
        /* checked below */
      }
    }
    const left = await this.files.listDurableFiles();
    const tmpLeft = await this.files.listTmpFiles();
    if (left.length > 0 || tmpLeft.length > 0) {
      throw new Error(`media wipe incomplete: ${left.length + tmpLeft.length} file(s) remain`);
    }
    return deleted;
  }

  /**
   * @deprecated Temp-file playback removed. Prefer registerForPlayback.
   * Kept as a no-op-returning-undefined so call sites compile during migration.
   */
  async ensurePlaybackUri(_row: LocalAttachment): Promise<string | undefined> {
    return undefined;
  }

  getCachedPlaybackUri(_attachmentId: string): string | undefined {
    return undefined;
  }

  isRegistered(attachmentId: string): boolean {
    return this.registered.has(attachmentId);
  }

  /**
   * Register attachment with native streaming decryptor. Converts legacy
   * local-wrap files to packed ciphertext first. Returns true when ready.
   */
  async registerForPlayback(row: LocalAttachment): Promise<boolean> {
    if (this.registered.has(row.attachmentId) && this.native) {
      return true;
    }
    if (!row.localUri) return false;

    if (!row.atRestEncrypted && !isAtRestUri(row.localUri)) {
      await this.migratePlaintextFile(row);
    }

    let durable =
      row.localUri && isAtRestUri(row.localUri)
        ? row.localUri
        : this.files.durableUri(row.attachmentId, MEDIA_AT_REST_EXT);

    let fileBytes: Uint8Array;
    try {
      fileBytes = await this.files.readFileBytes(durable);
    } catch {
      return false;
    }

    let format: GencFormat = detectGencFormat(
      fileBytes,
      row.chunkCount,
      row.plainSizeBytes,
      row.chunkSize,
    );

    if (format === "local-wrap") {
      // Convert legacy whole-file wrap → packed wire chunks (still ciphertext on disk).
      let plain: Uint8Array;
      try {
        plain = unwrapLocalFileV1({
          key: row.mediaKey,
          attachmentId: row.attachmentId,
          wrapped: fileBytes,
        });
      } catch {
        return false;
      }
      const packed = encryptPlaintextToPackedCipher({
        key: row.mediaKey,
        noncePrefix: row.noncePrefix,
        attachmentId: row.attachmentId,
        plainSize: row.plainSizeBytes,
        chunkSize: row.chunkSize,
        chunkCount: row.chunkCount,
        plaintext: plain,
      });
      plain.fill(0);
      durable = await this.persistPackedCipher(row.attachmentId, packed);
      fileBytes = packed;
      format = "packed";
    }

    if (!this.native) {
      // Web / unit tests without native: mark registered for UI gated paths.
      this.registered.add(row.attachmentId);
      return true;
    }

    try {
      this.native.registerSession({
        attachmentId: row.attachmentId,
        fileUri: durable,
        keyBase64: this.bytesToBase64(row.mediaKey),
        noncePrefixBase64: this.bytesToBase64(row.noncePrefix),
        plainSize: row.plainSizeBytes,
        chunkSize: row.chunkSize,
        chunkCount: row.chunkCount,
        mimeType: row.mimeType,
        format: format === "packed" ? "packed" : "fixed-slot",
      });
      this.registered.add(row.attachmentId);
      return true;
    } catch {
      return false;
    }
  }

  async unregister(attachmentId: string): Promise<void> {
    this.registered.delete(attachmentId);
    try {
      this.native?.unregisterSession(attachmentId);
    } catch {
      /* ignore */
    }
  }

  /**
   * Round 6 (disappearing messages): stop playback and delete every file of an attachment —
   * the durable .genc, the stored local/source URIs. Best effort per file (missing is fine).
   */
  async deleteAttachmentFiles(row: Pick<LocalAttachment, "attachmentId" | "localUri" | "sourceUri">): Promise<number> {
    await this.unregister(row.attachmentId);
    const uris = new Set<string>([this.files.durableUri(row.attachmentId, MEDIA_AT_REST_EXT)]);
    if (row.localUri) uris.add(row.localUri);
    if (row.sourceUri) uris.add(row.sourceUri);
    let deleted = 0;
    try {
      // GC-15: a decrypted copy made for "Open / Save" of a file.
      if (this.files.deleteTmpForAttachment) await this.files.deleteTmpForAttachment(row.attachmentId);
      else await this.files.deleteFile(this.files.tmpUri(row.attachmentId, SHARE_TMP_EXT));
    } catch {
      /* none made */
    }
    for (const uri of uris) {
      try {
        await this.files.deleteFile(uri);
        deleted++;
      } catch {
        /* already gone */
      }
    }
    return deleted;
  }

  /**
   * GC-15: decrypt a downloaded / sent attachment into memory (photos are shown from memory, never
   * written to disk as plaintext). Throws when the file is missing or does not authenticate.
   */
  async readPlaintext(
    row: Pick<LocalAttachment, "attachmentId" | "localUri" | "mediaKey" | "noncePrefix" | "plainSizeBytes" | "chunkSize" | "chunkCount">,
  ): Promise<Uint8Array> {
    const uri = row.localUri && isAtRestUri(row.localUri) ? row.localUri : this.files.durableUri(row.attachmentId, MEDIA_AT_REST_EXT);
    const fileBytes = await this.files.readFileBytes(uri);
    const format = detectGencFormat(fileBytes, row.chunkCount, row.plainSizeBytes, row.chunkSize);
    const common = {
      key: row.mediaKey,
      noncePrefix: row.noncePrefix,
      attachmentId: row.attachmentId,
      plainSize: row.plainSizeBytes,
      chunkCount: row.chunkCount,
    };
    if (format === "packed") return decryptPackedCipherToPlaintext({ ...common, packed: fileBytes });
    if (format === "local-wrap") {
      return unwrapLocalFileV1({ key: row.mediaKey, attachmentId: row.attachmentId, wrapped: fileBytes });
    }
    return decryptFixedSlotCipherToPlaintext({ ...common, chunkSize: row.chunkSize, fileBytes });
  }

  /**
   * GC-15: a plaintext copy of a file for the system "Open with / Save" sheet, named like the
   * original. It lives only in the temp folder, which is wiped when the app locks, and is deleted
   * with the message when it disappears. Returns its URI.
   */
  async materializeForShare(
    row: Pick<LocalAttachment, "attachmentId" | "localUri" | "mediaKey" | "noncePrefix" | "plainSizeBytes" | "chunkSize" | "chunkCount" | "fileName" | "mimeType">,
  ): Promise<string> {
    const plain = await this.readPlaintext(row);
    try {
      await this.files.ensureDir("tmp");
      const name = row.fileName || `file.${SHARE_TMP_EXT}`;
      let uri: string;
      if (this.files.writeTmpNamedFile) {
        uri = await this.files.writeTmpNamedFile(row.attachmentId, name, plain);
      } else {
        uri = this.files.tmpUri(row.attachmentId, SHARE_TMP_EXT);
        await this.files.writeFileBytes(uri, plain);
      }
      await Promise.resolve(this.onShareTempCreated?.(uri, row.attachmentId)).catch(() => undefined);
      return uri;
    } finally {
      plain.fill(0);
    }
  }

  /**
   * Persist packed wire ciphertext under Documents/gdot-media/{id}.genc.
   * Returns the durable URI.
   */
  async persistPackedCipher(
    attachmentId: string,
    packed: Uint8Array,
  ): Promise<string> {
    await this.files.ensureDir("durable");
    const uri = this.files.durableUri(attachmentId, MEDIA_AT_REST_EXT);
    await this.files.writeFileBytes(uri, packed);
    return uri;
  }

  /**
   * Best-effort delete of a plaintext source after durable .genc is written.
   * Skips when source is missing, identical to durable, or already a .genc URI.
   */
  async scrubPlaintextSource(
    sourceUri: string | undefined | null,
    durableUri: string,
  ): Promise<void> {
    if (!sourceUri || sourceUri === durableUri || isAtRestUri(sourceUri)) return;
    try {
      await this.files.deleteFile(sourceUri);
    } catch {
      /* best-effort — recorder/cache paths may already be gone */
    }
  }

  /** Read durable packed ciphertext bytes (for outbox resume without plaintext). */
  async readDurablePacked(uri: string): Promise<Uint8Array> {
    return this.files.readFileBytes(uri);
  }

  /** Encrypt a legacy plaintext Documents file in place → .genc, delete plain. */
  async migratePlaintextFile(row: LocalAttachment): Promise<string | null> {
    if (!row.localUri || isAtRestUri(row.localUri)) return row.localUri ?? null;
    let plain: Uint8Array;
    try {
      plain = await this.files.readFileBytes(row.localUri);
    } catch {
      return null;
    }
    let durableBytes: Uint8Array;
    try {
      durableBytes = encryptPlaintextToPackedCipher({
        key: row.mediaKey,
        noncePrefix: row.noncePrefix,
        attachmentId: row.attachmentId,
        plainSize: row.plainSizeBytes,
        chunkSize: row.chunkSize,
        chunkCount: row.chunkCount,
        plaintext: plain,
      });
    } catch {
      durableBytes = wrapLocalFileV1({
        key: row.mediaKey,
        attachmentId: row.attachmentId,
        plaintext: plain,
      });
    }
    const durable = await this.persistPackedCipher(row.attachmentId, durableBytes);
    plain.fill(0);
    try {
      await this.files.deleteFile(row.localUri);
    } catch {
      /* best-effort */
    }
    return durable;
  }
}

/** In-memory vault file access for unit tests. */
export class MemoryVaultFileAccess implements VaultFileAccess {
  readonly durable = new Map<string, Uint8Array>();
  readonly tmp = new Map<string, Uint8Array>();

  async readFileBytes(uri: string): Promise<Uint8Array> {
    const b = this.durable.get(uri) ?? this.tmp.get(uri);
    if (!b) throw new Error(`missing ${uri}`);
    return new Uint8Array(b);
  }

  async writeFileBytes(uri: string, bytes: Uint8Array): Promise<void> {
    const copy = new Uint8Array(bytes);
    if (uri.includes("/tmp/") || uri.includes("gdot-media-tmp")) {
      this.tmp.set(uri, copy);
    } else {
      this.durable.set(uri, copy);
    }
  }

  async deleteFile(uri: string): Promise<void> {
    this.durable.delete(uri);
    this.tmp.delete(uri);
  }

  async ensureDir(_kind: "durable" | "tmp"): Promise<void> {}

  durableUri(attachmentId: string, ext = MEDIA_AT_REST_EXT): string {
    return `memory://gdot-media/${attachmentId}.${ext}`;
  }

  tmpUri(attachmentId: string, ext: string): string {
    return `memory://gdot-media-tmp/${attachmentId}.${ext}`;
  }

  async listDurableFiles(): Promise<string[]> {
    return [...this.durable.keys()];
  }

  async listTmpFiles(): Promise<string[]> {
    return [...this.tmp.keys()];
  }

  async wipeTmp(): Promise<number> {
    const n = this.tmp.size;
    this.tmp.clear();
    return n;
  }

  async writeTmpNamedFile(attachmentId: string, fileName: string, bytes: Uint8Array): Promise<string> {
    const uri = `memory://gdot-media-tmp/${attachmentId}/${encodeURIComponent(fileName)}`;
    this.tmp.set(uri, new Uint8Array(bytes));
    return uri;
  }

  async deleteTmpForAttachment(attachmentId: string): Promise<void> {
    for (const uri of [...this.tmp.keys()]) {
      if (uri.startsWith(`memory://gdot-media-tmp/${attachmentId}/`) || uri.startsWith(`memory://gdot-media-tmp/${attachmentId}.`)) {
        this.tmp.delete(uri);
      }
    }
  }
}
