import type { IDatabase } from "./database-types";
import {
  DEFAULT_MESH_SETTINGS,
  type MeshSettings,
  type MeshTransportKind,
} from "../mesh/mesh-types";

export type MeshRelayQueueStatus = "queued" | "sent" | "delivered" | "failed";

export interface MeshRelayQueueItem {
  envelopeId: string;
  isOwn: boolean;
  isMedia: boolean;
  byteSize: number;
  hopCount: number;
  maxHops: number;
  /** Expiry timestamp in milliseconds since Unix epoch. */
  expiresAt: number;
  /** Creation timestamp in milliseconds since Unix epoch. */
  createdAt: number;
  envelopeBlob: Uint8Array;
  status: MeshRelayQueueStatus;
}

export interface MeshRelayEnqueueCaps {
  /** Max bytes for non-own relayed text/control envelopes (0 = unlimited). */
  relayTextMaxBytes: number;
  /** Max bytes for non-own relayed media envelopes (0 = unlimited). */
  relayMediaMaxBytes: number;
}

export interface MeshRelayEnqueueResult {
  accepted: boolean;
  evictedIds: string[];
}

export type MeshMediaTransferDirection = "outgoing" | "incoming";
export type MeshMediaTransferState =
  | "pending"
  | "transferring"
  | "paused"
  | "completed"
  | "failed";

export interface MeshMediaTransferRecord {
  transferId: string;
  direction: MeshMediaTransferDirection;
  peerId: string;
  filePath: string;
  fileSha256: string;
  totalBytes: number;
  chunkSize: number;
  totalChunks: number;
  /** Compact serialized acked chunk indices (e.g. comma-separated ranges or indices). */
  ackedBitmap: string;
  activeTransport: MeshTransportKind;
  state: MeshMediaTransferState;
  updatedAt: number;
}

export interface MeshRelayStats {
  ownQueuedCount: number;
  ownQueuedBytes: number;
  relayedTextCount: number;
  relayedTextBytes: number;
  relayedMediaCount: number;
  relayedMediaBytes: number;
  seenCount: number;
  activeMediaTransfers: number;
}

export interface IMeshRelayStore {
  hasSeen(envelopeId: string): Promise<boolean>;
  markSeen(envelopeId: string, seenAtMs: number, expiresAtMs: number): Promise<void>;
  enqueue(
    item: MeshRelayQueueItem,
    caps: MeshRelayEnqueueCaps,
  ): Promise<MeshRelayEnqueueResult>;
  getQueued(envelopeId: string): Promise<MeshRelayQueueItem | null>;
  listQueued(nowMs?: number): Promise<MeshRelayQueueItem[]>;
  updateStatus(envelopeId: string, status: MeshRelayQueueStatus): Promise<void>;
  removeQueued(envelopeId: string): Promise<void>;
  purgeExpired(nowMs?: number): Promise<{ removedQueue: number; removedSeen: number }>;
  /** Removes specific envelopes (e.g. when disappearing messages expire). */
  purgeEnvelopes(envelopeIds: readonly string[]): Promise<number>;
  getStats(nowMs?: number): Promise<MeshRelayStats>;
  upsertMediaTransfer(record: MeshMediaTransferRecord): Promise<void>;
  getMediaTransfer(transferId: string): Promise<MeshMediaTransferRecord | null>;
  listMediaTransfers(state?: MeshMediaTransferState): Promise<MeshMediaTransferRecord[]>;
  deleteMediaTransfer(transferId: string): Promise<void>;
  getSettings(): Promise<MeshSettings>;
  saveSettings(settings: MeshSettings): Promise<void>;
}

/** Encodes a set of chunk indices into a compact sorted range string, e.g. "0-4,7,9-12". */
export function serializeAckedBitmap(indices: Iterable<number>): string {
  const sorted = Array.from(new Set(indices))
    .filter((n) => Number.isInteger(n) && n >= 0)
    .sort((a, b) => a - b);
  if (sorted.length === 0) return "";
  const parts: string[] = [];
  let start = sorted[0]!;
  let prev = start;
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i]!;
    if (cur === prev + 1) {
      prev = cur;
    } else {
      parts.push(start === prev ? String(start) : `${start}-${prev}`);
      start = cur;
      prev = cur;
    }
  }
  parts.push(start === prev ? String(start) : `${start}-${prev}`);
  return parts.join(",");
}

/** Parses a compact range string back into a Set<number>. */
export function parseAckedBitmap(bitmap: string): Set<number> {
  const out = new Set<number>();
  if (!bitmap || !bitmap.trim()) return out;
  for (const token of bitmap.split(",")) {
    const trimmed = token.trim();
    if (!trimmed) continue;
    const dash = trimmed.indexOf("-");
    if (dash === -1) {
      const n = Number(trimmed);
      if (Number.isInteger(n) && n >= 0) out.add(n);
    } else {
      const a = Number(trimmed.slice(0, dash));
      const b = Number(trimmed.slice(dash + 1));
      if (Number.isInteger(a) && Number.isInteger(b) && a >= 0 && b >= a) {
        for (let i = a; i <= b; i++) out.add(i);
      }
    }
  }
  return out;
}

function normalizeSettings(raw: Partial<MeshSettings> | null | undefined): MeshSettings {
  if (!raw) return { ...DEFAULT_MESH_SETTINGS };
  return {
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_MESH_SETTINGS.enabled,
    mode:
      raw.mode === "always_on" || raw.mode === "auto_fallback"
        ? raw.mode
        : DEFAULT_MESH_SETTINGS.mode,
    enableLanHotspot:
      typeof raw.enableLanHotspot === "boolean"
        ? raw.enableLanHotspot
        : DEFAULT_MESH_SETTINGS.enableLanHotspot,
    enableWifiDirect:
      typeof raw.enableWifiDirect === "boolean"
        ? raw.enableWifiDirect
        : DEFAULT_MESH_SETTINGS.enableWifiDirect,
    enableMultipeer:
      typeof raw.enableMultipeer === "boolean"
        ? raw.enableMultipeer
        : DEFAULT_MESH_SETTINGS.enableMultipeer,
    enableClassicBt:
      typeof raw.enableClassicBt === "boolean"
        ? raw.enableClassicBt
        : DEFAULT_MESH_SETTINGS.enableClassicBt,
    enableBle:
      typeof raw.enableBle === "boolean" ? raw.enableBle : DEFAULT_MESH_SETTINGS.enableBle,
    relayEnabled:
      typeof raw.relayEnabled === "boolean"
        ? raw.relayEnabled
        : DEFAULT_MESH_SETTINGS.relayEnabled,
    relayTextMaxBytes:
      typeof raw.relayTextMaxBytes === "number" && raw.relayTextMaxBytes >= 0
        ? raw.relayTextMaxBytes
        : DEFAULT_MESH_SETTINGS.relayTextMaxBytes,
    relayMediaMaxBytes:
      typeof raw.relayMediaMaxBytes === "number" && raw.relayMediaMaxBytes >= 0
        ? raw.relayMediaMaxBytes
        : DEFAULT_MESH_SETTINGS.relayMediaMaxBytes,
  };
}

const MESH_RELAY_QUEUE_COLUMNS =
  "envelope_id, is_own, is_media, byte_size, hop_count, max_hops, expires_at, created_at, envelope_blob, status";
const MESH_MEDIA_TRANSFER_COLUMNS =
  "transfer_id, direction, peer_id, file_path, file_sha256, total_bytes, chunk_size, total_chunks, acked_bitmap, active_transport, state, updated_at";

type QueueRow = {
  envelope_id: string;
  is_own: number;
  is_media: number;
  byte_size: number;
  hop_count: number;
  max_hops: number;
  expires_at: number;
  created_at: number;
  envelope_blob: Uint8Array;
  status: string;
};

type TransferRow = {
  transfer_id: string;
  direction: string;
  peer_id: string;
  file_path: string;
  file_sha256: string;
  total_bytes: number;
  chunk_size: number;
  total_chunks: number;
  acked_bitmap: string;
  active_transport: string;
  state: string;
  updated_at: number;
};

function mapQueueRow(r: QueueRow): MeshRelayQueueItem {
  return {
    envelopeId: r.envelope_id,
    isOwn: r.is_own === 1,
    isMedia: r.is_media === 1,
    byteSize: r.byte_size,
    hopCount: r.hop_count,
    maxHops: r.max_hops,
    expiresAt: r.expires_at,
    createdAt: r.created_at,
    envelopeBlob: r.envelope_blob instanceof Uint8Array ? r.envelope_blob : new Uint8Array(r.envelope_blob),
    status: r.status as MeshRelayQueueStatus,
  };
}

function mapTransferRow(r: TransferRow): MeshMediaTransferRecord {
  return {
    transferId: r.transfer_id,
    direction: r.direction as MeshMediaTransferDirection,
    peerId: r.peer_id,
    filePath: r.file_path,
    fileSha256: r.file_sha256,
    totalBytes: r.total_bytes,
    chunkSize: r.chunk_size,
    totalChunks: r.total_chunks,
    ackedBitmap: r.acked_bitmap,
    activeTransport: r.active_transport as MeshTransportKind,
    state: r.state as MeshMediaTransferState,
    updatedAt: r.updated_at,
  };
}

export class MeshRelayStore implements IMeshRelayStore {
  constructor(private readonly db: IDatabase) {}

  async hasSeen(envelopeId: string): Promise<boolean> {
    const row = await this.db.getFirst<{ envelope_id: string }>(
      "SELECT envelope_id FROM mesh_seen_envelopes WHERE envelope_id = ?",
      [envelopeId],
    );
    return row !== null;
  }

  async markSeen(envelopeId: string, seenAtMs: number, expiresAtMs: number): Promise<void> {
    await this.db.run(
      `INSERT OR REPLACE INTO mesh_seen_envelopes (envelope_id, seen_at, expires_at)
       VALUES (?, ?, ?)`,
      [envelopeId, seenAtMs, expiresAtMs],
    );
  }

  async enqueue(
    item: MeshRelayQueueItem,
    caps: MeshRelayEnqueueCaps,
  ): Promise<MeshRelayEnqueueResult> {
    const evictedIds: string[] = [];
    const cap = item.isMedia ? caps.relayMediaMaxBytes : caps.relayTextMaxBytes;

    // Own outgoing messages are never capped or evicted; cap === 0 means unlimited.
    if (!item.isOwn && cap > 0) {
      if (item.byteSize > cap) {
        return { accepted: false, evictedIds };
      }

      const isMediaInt = item.isMedia ? 1 : 0;
      const sumRow = await this.db.getFirst<{ total: number | null }>(
        `SELECT SUM(byte_size) AS total
           FROM mesh_relay_queue
          WHERE is_own = 0 AND is_media = ? AND envelope_id <> ?`,
        [isMediaInt, item.envelopeId],
      );
      let currentBytes = sumRow?.total ?? 0;

      if (currentBytes + item.byteSize > cap) {
        const candidates = await this.db.getAll<{ envelope_id: string; byte_size: number }>(
          `SELECT envelope_id, byte_size
             FROM mesh_relay_queue
            WHERE is_own = 0 AND is_media = ? AND envelope_id <> ?
            ORDER BY created_at ASC, envelope_id ASC`,
          [isMediaInt, item.envelopeId],
        );
        for (const c of candidates) {
          if (currentBytes + item.byteSize <= cap) break;
          await this.db.run("DELETE FROM mesh_relay_queue WHERE envelope_id = ?", [
            c.envelope_id,
          ]);
          evictedIds.push(c.envelope_id);
          currentBytes -= c.byte_size;
        }
      }
    }

    await this.db.run(
      `INSERT OR REPLACE INTO mesh_relay_queue (
         envelope_id, is_own, is_media, byte_size, hop_count, max_hops,
         expires_at, created_at, envelope_blob, status
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        item.envelopeId,
        item.isOwn ? 1 : 0,
        item.isMedia ? 1 : 0,
        item.byteSize,
        item.hopCount,
        item.maxHops,
        item.expiresAt,
        item.createdAt,
        item.envelopeBlob,
        item.status,
      ],
    );

    return { accepted: true, evictedIds };
  }

  async getQueued(envelopeId: string): Promise<MeshRelayQueueItem | null> {
    const row = await this.db.getFirst<QueueRow>(
      `SELECT ${MESH_RELAY_QUEUE_COLUMNS} FROM mesh_relay_queue WHERE envelope_id = ?`,
      [envelopeId],
    );
    return row ? mapQueueRow(row) : null;
  }

  async listQueued(nowMs: number = Date.now()): Promise<MeshRelayQueueItem[]> {
    const rows = await this.db.getAll<QueueRow>(
      `SELECT ${MESH_RELAY_QUEUE_COLUMNS} FROM mesh_relay_queue
        WHERE expires_at > ? AND status = 'queued'
        ORDER BY is_own DESC, created_at ASC`,
      [nowMs],
    );
    return rows.map(mapQueueRow);
  }

  async updateStatus(envelopeId: string, status: MeshRelayQueueStatus): Promise<void> {
    await this.db.run("UPDATE mesh_relay_queue SET status = ? WHERE envelope_id = ?", [
      status,
      envelopeId,
    ]);
  }

  async removeQueued(envelopeId: string): Promise<void> {
    await this.db.run("DELETE FROM mesh_relay_queue WHERE envelope_id = ?", [envelopeId]);
  }

  async purgeExpired(
    nowMs: number = Date.now(),
  ): Promise<{ removedQueue: number; removedSeen: number }> {
    const q = await this.db.run("DELETE FROM mesh_relay_queue WHERE expires_at <= ?", [nowMs]);
    const s = await this.db.run("DELETE FROM mesh_seen_envelopes WHERE expires_at <= ?", [nowMs]);
    return { removedQueue: q.changes, removedSeen: s.changes };
  }

  async purgeEnvelopes(envelopeIds: readonly string[]): Promise<number> {
    let removed = 0;
    for (const id of envelopeIds) {
      const res = await this.db.run("DELETE FROM mesh_relay_queue WHERE envelope_id = ?", [id]);
      removed += res.changes;
    }
    return removed;
  }

  async getStats(nowMs: number = Date.now()): Promise<MeshRelayStats> {
    const rows = await this.db.getAll<{
      is_own: number;
      is_media: number;
      cnt: number;
      bytes: number | null;
    }>(
      `SELECT is_own, is_media, COUNT(*) AS cnt, SUM(byte_size) AS bytes
         FROM mesh_relay_queue
        WHERE expires_at > ? AND status = 'queued'
        GROUP BY is_own, is_media`,
      [nowMs],
    );
    const seenRow = await this.db.getFirst<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM mesh_seen_envelopes WHERE expires_at > ?",
      [nowMs],
    );
    const transferRow = await this.db.getFirst<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM mesh_media_transfers WHERE state IN ('pending', 'transferring', 'paused')",
    );

    const stats: MeshRelayStats = {
      ownQueuedCount: 0,
      ownQueuedBytes: 0,
      relayedTextCount: 0,
      relayedTextBytes: 0,
      relayedMediaCount: 0,
      relayedMediaBytes: 0,
      seenCount: seenRow?.cnt ?? 0,
      activeMediaTransfers: transferRow?.cnt ?? 0,
    };

    for (const r of rows) {
      const b = r.bytes ?? 0;
      if (r.is_own === 1) {
        stats.ownQueuedCount += r.cnt;
        stats.ownQueuedBytes += b;
      } else if (r.is_media === 1) {
        stats.relayedMediaCount += r.cnt;
        stats.relayedMediaBytes += b;
      } else {
        stats.relayedTextCount += r.cnt;
        stats.relayedTextBytes += b;
      }
    }
    return stats;
  }

  async upsertMediaTransfer(record: MeshMediaTransferRecord): Promise<void> {
    await this.db.run(
      `INSERT OR REPLACE INTO mesh_media_transfers (
         transfer_id, direction, peer_id, file_path, file_sha256,
         total_bytes, chunk_size, total_chunks, acked_bitmap,
         active_transport, state, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        record.transferId,
        record.direction,
        record.peerId,
        record.filePath,
        record.fileSha256,
        record.totalBytes,
        record.chunkSize,
        record.totalChunks,
        record.ackedBitmap,
        record.activeTransport,
        record.state,
        record.updatedAt,
      ],
    );
  }

  async getMediaTransfer(transferId: string): Promise<MeshMediaTransferRecord | null> {
    const row = await this.db.getFirst<TransferRow>(
      `SELECT ${MESH_MEDIA_TRANSFER_COLUMNS} FROM mesh_media_transfers WHERE transfer_id = ?`,
      [transferId],
    );
    return row ? mapTransferRow(row) : null;
  }

  async listMediaTransfers(state?: MeshMediaTransferState): Promise<MeshMediaTransferRecord[]> {
    const rows = state
      ? await this.db.getAll<TransferRow>(
          `SELECT ${MESH_MEDIA_TRANSFER_COLUMNS} FROM mesh_media_transfers WHERE state = ? ORDER BY updated_at DESC`,
          [state],
        )
      : await this.db.getAll<TransferRow>(
          `SELECT ${MESH_MEDIA_TRANSFER_COLUMNS} FROM mesh_media_transfers ORDER BY updated_at DESC`,
        );
    return rows.map(mapTransferRow);
  }

  async deleteMediaTransfer(transferId: string): Promise<void> {
    await this.db.run("DELETE FROM mesh_media_transfers WHERE transfer_id = ?", [transferId]);
  }

  async getSettings(): Promise<MeshSettings> {
    const row = await this.db.getFirst<{ settings_json: string }>(
      "SELECT settings_json FROM mesh_settings WHERE id = 1",
    );
    if (!row) return { ...DEFAULT_MESH_SETTINGS };
    try {
      return normalizeSettings(JSON.parse(row.settings_json) as Partial<MeshSettings>);
    } catch {
      return { ...DEFAULT_MESH_SETTINGS };
    }
  }

  async saveSettings(settings: MeshSettings): Promise<void> {
    const normalized = normalizeSettings(settings);
    await this.db.run(
      `INSERT OR REPLACE INTO mesh_settings (id, settings_json, updated_at)
       VALUES (1, ?, ?)`,
      [JSON.stringify(normalized), Date.now()],
    );
  }
}

/** In-memory implementation for isolated unit & multi-hop simulation tests. */
export class MemoryMeshRelayStore implements IMeshRelayStore {
  private readonly queue = new Map<string, MeshRelayQueueItem>();
  private readonly seen = new Map<string, { seenAt: number; expiresAt: number }>();
  private readonly transfers = new Map<string, MeshMediaTransferRecord>();
  private settings: MeshSettings = { ...DEFAULT_MESH_SETTINGS };

  async hasSeen(envelopeId: string): Promise<boolean> {
    return this.seen.has(envelopeId);
  }

  async markSeen(envelopeId: string, seenAtMs: number, expiresAtMs: number): Promise<void> {
    this.seen.set(envelopeId, { seenAt: seenAtMs, expiresAt: expiresAtMs });
  }

  async enqueue(
    item: MeshRelayQueueItem,
    caps: MeshRelayEnqueueCaps,
  ): Promise<MeshRelayEnqueueResult> {
    const evictedIds: string[] = [];
    const cap = item.isMedia ? caps.relayMediaMaxBytes : caps.relayTextMaxBytes;

    if (!item.isOwn && cap > 0) {
      if (item.byteSize > cap) {
        return { accepted: false, evictedIds };
      }

      const sameBucket = Array.from(this.queue.values())
        .filter((e) => !e.isOwn && e.isMedia === item.isMedia && e.envelopeId !== item.envelopeId)
        .sort((a, b) => a.createdAt - b.createdAt || a.envelopeId.localeCompare(b.envelopeId));

      let currentBytes = sameBucket.reduce((sum, e) => sum + e.byteSize, 0);
      for (const candidate of sameBucket) {
        if (currentBytes + item.byteSize <= cap) break;
        this.queue.delete(candidate.envelopeId);
        evictedIds.push(candidate.envelopeId);
        currentBytes -= candidate.byteSize;
      }
    }

    this.queue.set(item.envelopeId, {
      ...item,
      envelopeBlob: new Uint8Array(item.envelopeBlob),
    });
    return { accepted: true, evictedIds };
  }

  async getQueued(envelopeId: string): Promise<MeshRelayQueueItem | null> {
    const hit = this.queue.get(envelopeId);
    return hit ? { ...hit, envelopeBlob: new Uint8Array(hit.envelopeBlob) } : null;
  }

  async listQueued(nowMs: number = Date.now()): Promise<MeshRelayQueueItem[]> {
    return Array.from(this.queue.values())
      .filter((e) => e.expiresAt > nowMs && e.status === "queued")
      .sort((a, b) => {
        if (a.isOwn !== b.isOwn) return a.isOwn ? -1 : 1;
        return a.createdAt - b.createdAt;
      })
      .map((e) => ({ ...e, envelopeBlob: new Uint8Array(e.envelopeBlob) }));
  }

  async updateStatus(envelopeId: string, status: MeshRelayQueueStatus): Promise<void> {
    const hit = this.queue.get(envelopeId);
    if (hit) hit.status = status;
  }

  async removeQueued(envelopeId: string): Promise<void> {
    this.queue.delete(envelopeId);
  }

  async purgeExpired(
    nowMs: number = Date.now(),
  ): Promise<{ removedQueue: number; removedSeen: number }> {
    let removedQueue = 0;
    for (const [id, item] of this.queue.entries()) {
      if (item.expiresAt <= nowMs) {
        this.queue.delete(id);
        removedQueue++;
      }
    }
    let removedSeen = 0;
    for (const [id, entry] of this.seen.entries()) {
      if (entry.expiresAt <= nowMs) {
        this.seen.delete(id);
        removedSeen++;
      }
    }
    return { removedQueue, removedSeen };
  }

  async purgeEnvelopes(envelopeIds: readonly string[]): Promise<number> {
    let removed = 0;
    for (const id of envelopeIds) {
      if (this.queue.delete(id)) removed++;
    }
    return removed;
  }

  async getStats(nowMs: number = Date.now()): Promise<MeshRelayStats> {
    const stats: MeshRelayStats = {
      ownQueuedCount: 0,
      ownQueuedBytes: 0,
      relayedTextCount: 0,
      relayedTextBytes: 0,
      relayedMediaCount: 0,
      relayedMediaBytes: 0,
      seenCount: 0,
      activeMediaTransfers: 0,
    };
    for (const item of this.queue.values()) {
      if (item.expiresAt <= nowMs || item.status !== "queued") continue;
      if (item.isOwn) {
        stats.ownQueuedCount++;
        stats.ownQueuedBytes += item.byteSize;
      } else if (item.isMedia) {
        stats.relayedMediaCount++;
        stats.relayedMediaBytes += item.byteSize;
      } else {
        stats.relayedTextCount++;
        stats.relayedTextBytes += item.byteSize;
      }
    }
    for (const entry of this.seen.values()) {
      if (entry.expiresAt > nowMs) stats.seenCount++;
    }
    for (const t of this.transfers.values()) {
      if (t.state === "pending" || t.state === "transferring" || t.state === "paused") {
        stats.activeMediaTransfers++;
      }
    }
    return stats;
  }

  async upsertMediaTransfer(record: MeshMediaTransferRecord): Promise<void> {
    this.transfers.set(record.transferId, { ...record });
  }

  async getMediaTransfer(transferId: string): Promise<MeshMediaTransferRecord | null> {
    const hit = this.transfers.get(transferId);
    return hit ? { ...hit } : null;
  }

  async listMediaTransfers(state?: MeshMediaTransferState): Promise<MeshMediaTransferRecord[]> {
    const all = Array.from(this.transfers.values());
    const filtered = state ? all.filter((r) => r.state === state) : all;
    return filtered.sort((a, b) => b.updatedAt - a.updatedAt).map((r) => ({ ...r }));
  }

  async deleteMediaTransfer(transferId: string): Promise<void> {
    this.transfers.delete(transferId);
  }

  async getSettings(): Promise<MeshSettings> {
    return { ...this.settings };
  }

  async saveSettings(settings: MeshSettings): Promise<void> {
    this.settings = normalizeSettings(settings);
  }
}

