/**
 * Phase 3 round 1b — persistence of running chat-history transfers (migration 021) and of the rows
 * an import created (for a cancel). SQL implementation and an in-memory one with the same rules.
 */
import type { IDatabase } from "@/lib/db/database-types";
import type { ExportCursor } from "@/lib/history/history-exporter";
import type { ImportItem, ImportItemKind } from "@/lib/history/history-importer";
import type { MediaMode } from "@/lib/history/history-protocol";

export type HistoryRole = "source" | "target";
export type HistoryTransferState = "awaiting_accept" | "sending" | "receiving" | "paused";
export type AckedSegment = { seg: number; digest: string };
/** A segment the sender uploaded but the receiver has not confirmed yet. */
export type PendingSegment = { seg: number; digest: string; blobId: string; cursor: ExportCursor | null };
export type TransferStats = { messages: number; bytes: number; segments: number };

export type HistoryTransferRow = {
  transferId: string;
  role: HistoryRole;
  peerDeviceId: string;
  state: HistoryTransferState;
  mediaMode: MediaMode;
  rootKey: Uint8Array | null;
  transcript: Uint8Array | null;
  listVersion: number;
  nextSeg: number;
  cursor: ExportCursor | null;
  acked: AckedSegment[];
  pending: PendingSegment[];
  stats: TransferStats;
  error: string | null;
  createdAt: number;
  updatedAt: number;
};

export interface IHistoryTransferStore {
  get(transferId: string): Promise<HistoryTransferRow | null>;
  list(): Promise<HistoryTransferRow[]>;
  save(row: HistoryTransferRow): Promise<void>;
  /** Removes the row (with its root key) and its import log. */
  delete(transferId: string): Promise<void>;
  addItems(transferId: string, items: ImportItem[]): Promise<void>;
  listItems(transferId: string): Promise<ImportItem[]>;
}

const HISTORY_TRANSFER_COLUMNS =
  "transfer_id, role, peer_device_id, state, media_mode, root_key, transcript, list_version, next_seg, cursor_json, acked_json, pending_json, stats_json, error, created_at, updated_at";

type Row = {
  transfer_id: string;
  role: string;
  peer_device_id: string;
  state: string;
  media_mode: string;
  root_key: Uint8Array | null;
  transcript: Uint8Array | null;
  list_version: number;
  next_seg: number;
  cursor_json: string | null;
  acked_json: string;
  pending_json: string;
  stats_json: string;
  error: string | null;
  created_at: number;
  updated_at: number;
};

function json<T>(s: string | null, fallback: T): T {
  if (!s) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}

function toBytes(v: unknown): Uint8Array | null {
  if (v == null) return null;
  if (v instanceof Uint8Array) return new Uint8Array(v);
  if (Array.isArray(v)) return Uint8Array.from(v as number[]);
  return null;
}

function mapRow(r: Row): HistoryTransferRow {
  return {
    transferId: r.transfer_id,
    role: r.role === "target" ? "target" : "source",
    peerDeviceId: r.peer_device_id,
    state: r.state as HistoryTransferState,
    mediaMode: r.media_mode as MediaMode,
    rootKey: toBytes(r.root_key),
    transcript: toBytes(r.transcript),
    listVersion: r.list_version,
    nextSeg: r.next_seg,
    cursor: json<ExportCursor | null>(r.cursor_json, null),
    acked: json<AckedSegment[]>(r.acked_json, []),
    pending: json<PendingSegment[]>(r.pending_json, []),
    stats: json<TransferStats>(r.stats_json, { messages: 0, bytes: 0, segments: 0 }),
    error: r.error,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export class SqlHistoryTransferStore implements IHistoryTransferStore {
  constructor(private readonly db: IDatabase) {}

  async get(transferId: string): Promise<HistoryTransferRow | null> {
    const r = await this.db.getFirst<Row>(`SELECT ${HISTORY_TRANSFER_COLUMNS} FROM history_transfers WHERE transfer_id = ?`, [transferId]);
    return r ? mapRow(r) : null;
  }

  async list(): Promise<HistoryTransferRow[]> {
    return (await this.db.getAll<Row>(`SELECT ${HISTORY_TRANSFER_COLUMNS} FROM history_transfers ORDER BY created_at`)).map(mapRow);
  }

  async save(row: HistoryTransferRow): Promise<void> {
    await this.db.run(
      `INSERT INTO history_transfers (transfer_id, role, peer_device_id, state, media_mode, root_key, transcript, list_version,
         next_seg, cursor_json, acked_json, pending_json, stats_json, error, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(transfer_id) DO UPDATE SET
         state = excluded.state, root_key = excluded.root_key, transcript = excluded.transcript,
         list_version = excluded.list_version, next_seg = excluded.next_seg, cursor_json = excluded.cursor_json,
         acked_json = excluded.acked_json, pending_json = excluded.pending_json, stats_json = excluded.stats_json,
         error = excluded.error, updated_at = excluded.updated_at`,
      [
        row.transferId,
        row.role,
        row.peerDeviceId,
        row.state,
        row.mediaMode,
        row.rootKey,
        row.transcript,
        row.listVersion,
        row.nextSeg,
        row.cursor ? JSON.stringify(row.cursor) : null,
        JSON.stringify(row.acked),
        JSON.stringify(row.pending),
        JSON.stringify(row.stats),
        row.error,
        row.createdAt,
        row.updatedAt,
      ],
    );
  }

  async delete(transferId: string): Promise<void> {
    // Overwrite the key bytes before the row goes (SQLCipher pages are encrypted anyway).
    await this.db.run(`UPDATE history_transfers SET root_key = zeroblob(32), transcript = NULL WHERE transfer_id = ?`, [transferId]);
    await this.db.run(`DELETE FROM history_transfers WHERE transfer_id = ?`, [transferId]);
    await this.db.run(`DELETE FROM history_import_items WHERE transfer_id = ?`, [transferId]);
  }

  async addItems(transferId: string, items: ImportItem[]): Promise<void> {
    for (const i of items) {
      await this.db.run(`INSERT OR IGNORE INTO history_import_items (transfer_id, kind, item_id, extra) VALUES (?,?,?,?)`, [
        transferId,
        i.kind,
        i.id,
        i.extra ?? null,
      ]);
    }
  }

  async listItems(transferId: string): Promise<ImportItem[]> {
    const rows = await this.db.getAll<{ kind: string; item_id: string; extra: string | null }>(
      `SELECT kind, item_id, extra FROM history_import_items WHERE transfer_id = ?`,
      [transferId],
    );
    return rows.map((r) => ({ kind: r.kind as ImportItemKind, id: r.item_id, ...(r.extra != null ? { extra: r.extra } : {}) }));
  }
}

export class MemoryHistoryTransferStore implements IHistoryTransferStore {
  rows = new Map<string, HistoryTransferRow>();
  items = new Map<string, ImportItem[]>();

  async get(transferId: string): Promise<HistoryTransferRow | null> {
    const r = this.rows.get(transferId);
    return r ? structuredClone(r) : null;
  }
  async list(): Promise<HistoryTransferRow[]> {
    return [...this.rows.values()].sort((a, b) => a.createdAt - b.createdAt).map((r) => structuredClone(r));
  }
  async save(row: HistoryTransferRow): Promise<void> {
    this.rows.set(row.transferId, structuredClone(row));
  }
  async delete(transferId: string): Promise<void> {
    this.rows.get(transferId)?.rootKey?.fill(0);
    this.rows.delete(transferId);
    this.items.delete(transferId);
  }
  async addItems(transferId: string, items: ImportItem[]): Promise<void> {
    const list = this.items.get(transferId) ?? [];
    for (const i of items) if (!list.some((x) => x.kind === i.kind && x.id === i.id)) list.push({ ...i });
    this.items.set(transferId, list);
  }
  async listItems(transferId: string): Promise<ImportItem[]> {
    return (this.items.get(transferId) ?? []).map((i) => ({ ...i }));
  }
}
