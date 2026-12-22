/**
 * P2-02 (Option 2): PII-free sidecar manifest for background cryptographic key-shredding
 * and file/notification reaping.
 *
 * Stored on disk OUTSIDE SQLCipher so Android (JobScheduler + Foreground Service) and iOS
 * (BGAppRefreshTask) can shred expired time-bucket keys, delete expired .genc / temp files,
 * and clear stale notifications while the app is closed or locked — without ever accessing
 * the PIN-protected database key.
 *
 * STRICT ZERO-PII INVARIANT:
 * This manifest contains ONLY:
 *  - Random 32-byte time-bucket keys and their numeric expiration timestamps
 *  - Opaque local file URIs/paths (.genc / temp copies) and their expiration timestamps
 *  - Numeric expiration timestamps for stale notification cleanup
 * NEVER store message text, sender names, user IDs, conversation IDs, or chat metadata here.
 */
import { base64ToBytes, bytesToBase64 } from "@/lib/crypto/encoding";

import {
  BUCKET_KEY_BYTES,
  bucketForExpiry,
  DEFAULT_BUCKET_WINDOW_MS,
  generateBucketKey,
  isSealedExpiringText,
  sealExpiringText,
  unsealExpiringText,
  zeroBytes,
  type ExpiringTextCodec,
} from "./ephemeral-bucket-cipher";

export const EXPIRY_MANIFEST_VERSION = 1 as const;

export type ManifestBucketEntry = {
  keyB64: string;
  expiresAtMs: number;
};

export type ManifestFileEntry = {
  path: string;
  expiresAtMs: number;
};

export type ExpiryReaperManifestData = {
  version: typeof EXPIRY_MANIFEST_VERSION;
  buckets: Record<string, ManifestBucketEntry>;
  files: ManifestFileEntry[];
  notifyExpiresAtMs: number[];
};

export interface IExpiryManifestStorage {
  read(): Promise<string | null>;
  write(json: string): Promise<void>;
  /** Native filesystem path for configuring native background reapers, or null in tests/web. */
  path(): string | null;
}

export class MemoryExpiryManifestStorage implements IExpiryManifestStorage {
  raw: string | null = null;
  constructor(private readonly mockPath: string | null = null) {}
  async read(): Promise<string | null> {
    return this.raw;
  }
  async write(json: string): Promise<void> {
    this.raw = json;
  }
  path(): string | null {
    return this.mockPath;
  }
}

export type ReapSummary = {
  shreddedBuckets: number;
  expiredFiles: string[];
  clearedNotifications: boolean;
};

type CachedBucket = {
  key: Uint8Array;
  keyB64: string;
  expiresAtMs: number;
};

export type ExpiryReaperManifestOptions = {
  storage: IExpiryManifestStorage;
  bucketWindowMs?: number;
  now?: () => number;
};

export class ExpiryReaperManifest implements ExpiringTextCodec {
  private readonly storage: IExpiryManifestStorage;
  private readonly bucketWindowMs: number;
  private readonly now: () => number;

  private buckets = new Map<string, CachedBucket>();
  private files = new Map<string, number>();
  private notifyExpiresAtMs = new Set<number>();
  private loaded = false;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(opts: ExpiryReaperManifestOptions) {
    this.storage = opts.storage;
    this.bucketWindowMs = opts.bucketWindowMs ?? DEFAULT_BUCKET_WINDOW_MS;
    this.now = opts.now ?? (() => Date.now());
  }

  manifestPath(): string | null {
    return this.storage.path();
  }

  /** Load manifest from disk (idempotent). */
  async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    await this.reload();
  }

  /**
   * Re-read manifest from disk and zero any previously cached keys that were shredded
   * by the native background reaper while the app was closed.
   */
  async reload(): Promise<void> {
    const raw = await this.storage.read().catch(() => null);
    const nextBuckets = new Map<string, CachedBucket>();
    const nextFiles = new Map<string, number>();
    const nextNotify = new Set<number>();

    if (raw) {
      try {
        const parsed = JSON.parse(raw) as Partial<ExpiryReaperManifestData>;
        if (parsed && typeof parsed === "object") {
          if (parsed.buckets && typeof parsed.buckets === "object") {
            for (const [id, entry] of Object.entries(parsed.buckets)) {
              if (!entry || typeof entry.keyB64 !== "string" || typeof entry.expiresAtMs !== "number") continue;
              try {
                const key = base64ToBytes(entry.keyB64);
                if (key.length !== BUCKET_KEY_BYTES) continue;
                nextBuckets.set(id, { key, keyB64: entry.keyB64, expiresAtMs: entry.expiresAtMs });
              } catch {
                /* skip malformed bucket */
              }
            }
          }
          if (Array.isArray(parsed.files)) {
            for (const f of parsed.files) {
              if (!f || typeof f.path !== "string" || !f.path || typeof f.expiresAtMs !== "number") continue;
              const prev = nextFiles.get(f.path);
              nextFiles.set(f.path, prev == null ? f.expiresAtMs : Math.min(prev, f.expiresAtMs));
            }
          }
          if (Array.isArray(parsed.notifyExpiresAtMs)) {
            for (const ts of parsed.notifyExpiresAtMs) {
              if (typeof ts === "number" && Number.isFinite(ts)) nextNotify.add(ts);
            }
          }
        }
      } catch {
        /* corrupt manifest treated as empty; old keys shredded */
      }
    }

    for (const [id, old] of this.buckets) {
      const kept = nextBuckets.get(id);
      if (!kept || kept.keyB64 !== old.keyB64) {
        zeroBytes(old.key);
      }
    }

    this.buckets = nextBuckets;
    this.files = nextFiles;
    this.notifyExpiresAtMs = nextNotify;
    this.loaded = true;
  }

  /** Get or create the time-bucket key for expiresAtMs, persisting to disk if newly created. */
  async getOrCreateBucket(expiresAtMs: number): Promise<{ bucketId: string; key: Uint8Array; expiresAtMs: number }> {
    await this.ensureLoaded();
    const { bucketId, expiresAtMs: bucketEndMs } = bucketForExpiry(expiresAtMs, this.bucketWindowMs);
    const existing = this.buckets.get(bucketId);
    if (existing) {
      return { bucketId, key: existing.key, expiresAtMs: existing.expiresAtMs };
    }
    const key = generateBucketKey();
    const keyB64 = bytesToBase64(key);
    this.buckets.set(bucketId, { key, keyB64, expiresAtMs: bucketEndMs });
    this.notifyExpiresAtMs.add(bucketEndMs);
    await this.persist();
    return { bucketId, key, expiresAtMs: bucketEndMs };
  }

  /**
   * Synchronous lookup for read-path unsealing.
   * Returns null if the bucket key is missing (shredded) or already expired at now().
   */
  getBucketKey(bucketId: string, nowMs: number = this.now()): Uint8Array | null {
    const b = this.buckets.get(bucketId);
    if (!b) return null;
    if (b.expiresAtMs <= nowMs) return null;
    return b.key;
  }

  /** Seal a message plaintext for expiresAtMs using its time-bucket key. */
  async sealMessage(messageId: string, plaintext: string, expiresAtMs: number): Promise<string> {
    const bucket = await this.getOrCreateBucket(expiresAtMs);
    return sealExpiringText(plaintext, bucket.key, bucket.bucketId, messageId);
  }

  /** Seal a conversation/group preview for expiresAtMs using its time-bucket key. */
  async sealPreview(conversationId: string, preview: string, expiresAtMs: number): Promise<string> {
    if (!preview) return "";
    const bucket = await this.getOrCreateBucket(expiresAtMs);
    return sealExpiringText(preview, bucket.key, bucket.bucketId, "preview:" + conversationId);
  }

  /** ExpiringTextCodec: unseal message plaintext; returns null if shredded. */
  unsealMessage(messageId: string, value: string): string | null {
    if (!isSealedExpiringText(value)) return value;
    const res = unsealExpiringText(value, (id) => this.getBucketKey(id), messageId);
    return res.ok ? res.plaintext : null;
  }

  /** ExpiringTextCodec: unseal conversation/group preview; returns "" if shredded. */
  unsealPreview(conversationId: string, value: string): string {
    if (!isSealedExpiringText(value)) return value;
    const res = unsealExpiringText(value, (id) => this.getBucketKey(id), "preview:" + conversationId);
    return res.ok ? res.plaintext : "";
  }

  /** Register an expiring .genc or temp file path so the background reaper can delete it. */
  async registerFile(filePath: string, expiresAtMs: number): Promise<void> {
    if (!filePath) return;
    await this.ensureLoaded();
    const prev = this.files.get(filePath);
    const next = prev == null ? expiresAtMs : Math.min(prev, expiresAtMs);
    if (prev === next) return;
    this.files.set(filePath, next);
    await this.persist();
  }

  /** Remove a file path from the manifest (e.g. after JS sweep already deleted it). */
  async unregisterFile(filePath: string): Promise<void> {
    if (!filePath) return;
    await this.ensureLoaded();
    if (!this.files.delete(filePath)) return;
    await this.persist();
  }

  /**
   * Reap all expired buckets, files, and notification markers <= nowMs.
   * Zeroes shredded key bytes in memory and persists the pruned manifest.
   */
  async reap(nowMs: number = this.now()): Promise<ReapSummary> {
    await this.ensureLoaded();
    let shreddedBuckets = 0;
    for (const [id, b] of this.buckets) {
      if (b.expiresAtMs <= nowMs) {
        zeroBytes(b.key);
        this.buckets.delete(id);
        shreddedBuckets++;
      }
    }
    const expiredFiles: string[] = [];
    for (const [path, exp] of this.files) {
      if (exp <= nowMs) {
        expiredFiles.push(path);
        this.files.delete(path);
      }
    }
    let expiredNotify = 0;
    for (const ts of this.notifyExpiresAtMs) {
      if (ts <= nowMs) {
        this.notifyExpiresAtMs.delete(ts);
        expiredNotify++;
      }
    }
    const changed = shreddedBuckets > 0 || expiredFiles.length > 0 || expiredNotify > 0;
    if (changed) {
      await this.persist();
    }
    return {
      shreddedBuckets,
      expiredFiles,
      clearedNotifications: changed,
    };
  }

  /** Shred every bucket key and clear the manifest (sign-out / duress wipe). */
  async shredAll(): Promise<void> {
    for (const b of this.buckets.values()) {
      zeroBytes(b.key);
    }
    this.buckets.clear();
    this.files.clear();
    this.notifyExpiresAtMs.clear();
    this.loaded = true;
    await this.persist();
  }

  /** Current snapshot (primarily for testing / diagnostics; never log keys). */
  snapshot(): ExpiryReaperManifestData {
    const buckets: Record<string, ManifestBucketEntry> = {};
    for (const [id, b] of this.buckets) {
      buckets[id] = { keyB64: b.keyB64, expiresAtMs: b.expiresAtMs };
    }
    const files: ManifestFileEntry[] = [...this.files.entries()]
      .sort((a, b) => a[1] - b[1])
      .map(([path, expiresAtMs]) => ({ path, expiresAtMs }));
    const notifyExpiresAtMs = [...this.notifyExpiresAtMs].sort((a, b) => a - b);
    return {
      version: EXPIRY_MANIFEST_VERSION,
      buckets,
      files,
      notifyExpiresAtMs,
    };
  }

  private persist(): Promise<void> {
    const serialized = JSON.stringify(this.snapshot());
    const next = this.writeChain
      .catch(() => undefined)
      .then(() => this.storage.write(serialized));
    this.writeChain = next;
    return next;
  }
}
