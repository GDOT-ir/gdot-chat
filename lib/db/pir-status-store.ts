import type { IDatabase } from "@/lib/db/database-types";

export type PirStatusShareTargetKind = "user" | "own_device";
export type PirStatusShareState = "pending" | "sent" | "revoke_pending";

export interface OwnPirStatusRecord {
  statusKey: Uint8Array | null;
  statusSlotIndex: number | null;
  statusRev: number;
  authorDeviceId: string | null;
  statusServerDomain: string | null;
  pendingRotation: boolean;
  pendingSlotDelete: boolean;
  updatedAt: number;
}

export interface PeerPirStatusRecord {
  userId: string;
  statusKey: Uint8Array;
  statusSlotIndex: number;
  statusRev: number;
  senderDeviceId: string | null;
  statusServerDomain: string | null;
  updatedAt: number;
}

export interface PirStatusShareRecord {
  targetKind: PirStatusShareTargetKind;
  targetId: string;
  statusRev: number;
  state: PirStatusShareState;
  updatedAt: number;
}

export interface IPirStatusStore {
  getOwn(): Promise<OwnPirStatusRecord>;
  saveOwn(next: OwnPirStatusRecord): Promise<void>;
  getPeer(userId: string): Promise<PeerPirStatusRecord | null>;
  listPeers(): Promise<PeerPirStatusRecord[]>;
  upsertPeer(record: PeerPirStatusRecord): Promise<void>;
  deletePeer(userId: string): Promise<void>;
  listShares(targetKind?: PirStatusShareTargetKind): Promise<PirStatusShareRecord[]>;
  upsertShare(record: PirStatusShareRecord): Promise<void>;
  deleteShare(targetKind: PirStatusShareTargetKind, targetId: string): Promise<void>;
  clearAll(): Promise<void>;
}

export function defaultOwnPirStatus(now = 0): OwnPirStatusRecord {
  return {
    statusKey: null,
    statusSlotIndex: null,
    statusRev: 0,
    authorDeviceId: null,
    statusServerDomain: null,
    pendingRotation: false,
    pendingSlotDelete: false,
    updatedAt: now,
  };
}

function asBytes(v: Uint8Array | null | undefined): Uint8Array | null {
  if (!v) return null;
  return v instanceof Uint8Array ? new Uint8Array(v) : new Uint8Array(v as ArrayLike<number>);
}

type OwnRow = {
  status_key: Uint8Array | null;
  status_slot_index: number | null;
  status_rev: number;
  author_device_id: string | null;
  status_server_domain: string | null;
  pending_rotation: number;
  pending_slot_delete: number;
  updated_at: number;
};

type PeerRow = {
  user_id: string;
  status_key: Uint8Array;
  status_slot_index: number;
  status_rev: number;
  sender_device_id: string | null;
  status_server_domain: string | null;
  updated_at: number;
};

type ShareRow = {
  target_kind: string;
  target_id: string;
  status_rev: number;
  state: string;
  updated_at: number;
};

function mapPeer(r: PeerRow): PeerPirStatusRecord {
  return {
    userId: r.user_id,
    statusKey: asBytes(r.status_key) ?? new Uint8Array(0),
    statusSlotIndex: r.status_slot_index,
    statusRev: r.status_rev,
    senderDeviceId: r.sender_device_id,
    statusServerDomain: r.status_server_domain,
    updatedAt: r.updated_at,
  };
}

export class SqlPirStatusStore implements IPirStatusStore {
  constructor(private readonly db: IDatabase) {}

  async getOwn(): Promise<OwnPirStatusRecord> {
    const row = await this.db.getFirst<OwnRow>(
      `SELECT status_key, status_slot_index, status_rev, author_device_id, status_server_domain,
              pending_rotation, pending_slot_delete, updated_at
       FROM own_pir_status WHERE id = 1`,
    );
    if (!row) return defaultOwnPirStatus();
    return {
      statusKey: asBytes(row.status_key),
      statusSlotIndex: row.status_slot_index,
      statusRev: row.status_rev,
      authorDeviceId: row.author_device_id,
      statusServerDomain: row.status_server_domain,
      pendingRotation: row.pending_rotation === 1,
      pendingSlotDelete: row.pending_slot_delete === 1,
      updatedAt: row.updated_at,
    };
  }

  async saveOwn(next: OwnPirStatusRecord): Promise<void> {
    await this.db.run(
      `INSERT OR REPLACE INTO own_pir_status (
        id, status_key, status_slot_index, status_rev, author_device_id, status_server_domain,
        pending_rotation, pending_slot_delete, updated_at
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        next.statusKey,
        next.statusSlotIndex,
        next.statusRev,
        next.authorDeviceId,
        next.statusServerDomain,
        next.pendingRotation ? 1 : 0,
        next.pendingSlotDelete ? 1 : 0,
        next.updatedAt,
      ],
    );
  }

  async getPeer(userId: string): Promise<PeerPirStatusRecord | null> {
    const row = await this.db.getFirst<PeerRow>(
      `SELECT user_id, status_key, status_slot_index, status_rev, sender_device_id, status_server_domain, updated_at
       FROM peer_pir_status WHERE user_id = ?`,
      [userId],
    );
    return row ? mapPeer(row) : null;
  }

  async listPeers(): Promise<PeerPirStatusRecord[]> {
    const rows = await this.db.getAll<PeerRow>(
      `SELECT user_id, status_key, status_slot_index, status_rev, sender_device_id, status_server_domain, updated_at
       FROM peer_pir_status`,
    );
    return rows.map(mapPeer);
  }

  async upsertPeer(record: PeerPirStatusRecord): Promise<void> {
    await this.db.run(
      `INSERT OR REPLACE INTO peer_pir_status (
        user_id, status_key, status_slot_index, status_rev, sender_device_id, status_server_domain, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        record.userId,
        record.statusKey,
        record.statusSlotIndex,
        record.statusRev,
        record.senderDeviceId,
        record.statusServerDomain,
        record.updatedAt,
      ],
    );
  }

  async deletePeer(userId: string): Promise<void> {
    await this.db.run("DELETE FROM peer_pir_status WHERE user_id = ?", [userId]);
  }

  async listShares(targetKind?: PirStatusShareTargetKind): Promise<PirStatusShareRecord[]> {
    const rows = targetKind
      ? await this.db.getAll<ShareRow>(
          "SELECT target_kind, target_id, status_rev, state, updated_at FROM pir_status_shares WHERE target_kind = ?",
          [targetKind],
        )
      : await this.db.getAll<ShareRow>(
          "SELECT target_kind, target_id, status_rev, state, updated_at FROM pir_status_shares",
        );
    return rows.map((r) => ({
      targetKind: r.target_kind as PirStatusShareTargetKind,
      targetId: r.target_id,
      statusRev: r.status_rev,
      state: r.state as PirStatusShareState,
      updatedAt: r.updated_at,
    }));
  }

  async upsertShare(record: PirStatusShareRecord): Promise<void> {
    await this.db.run(
      `INSERT OR REPLACE INTO pir_status_shares (target_kind, target_id, status_rev, state, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
      [record.targetKind, record.targetId, record.statusRev, record.state, record.updatedAt],
    );
  }

  async deleteShare(targetKind: PirStatusShareTargetKind, targetId: string): Promise<void> {
    await this.db.run("DELETE FROM pir_status_shares WHERE target_kind = ? AND target_id = ?", [targetKind, targetId]);
  }

  async clearAll(): Promise<void> {
    await this.db.run("DELETE FROM own_pir_status");
    await this.db.run("DELETE FROM peer_pir_status");
    await this.db.run("DELETE FROM pir_status_shares");
  }
}

export class MemoryPirStatusStore implements IPirStatusStore {
  private own: OwnPirStatusRecord = defaultOwnPirStatus();
  private readonly peers = new Map<string, PeerPirStatusRecord>();
  private readonly shares = new Map<string, PirStatusShareRecord>();

  async getOwn(): Promise<OwnPirStatusRecord> {
    return { ...this.own, statusKey: asBytes(this.own.statusKey) };
  }

  async saveOwn(next: OwnPirStatusRecord): Promise<void> {
    this.own = { ...next, statusKey: asBytes(next.statusKey) };
  }

  async getPeer(userId: string): Promise<PeerPirStatusRecord | null> {
    const p = this.peers.get(userId);
    return p ? { ...p, statusKey: new Uint8Array(p.statusKey) } : null;
  }

  async listPeers(): Promise<PeerPirStatusRecord[]> {
    return Array.from(this.peers.values()).map((p) => ({ ...p, statusKey: new Uint8Array(p.statusKey) }));
  }

  async upsertPeer(record: PeerPirStatusRecord): Promise<void> {
    this.peers.set(record.userId, { ...record, statusKey: new Uint8Array(record.statusKey) });
  }

  async deletePeer(userId: string): Promise<void> {
    this.peers.delete(userId);
  }

  async listShares(targetKind?: PirStatusShareTargetKind): Promise<PirStatusShareRecord[]> {
    const all = Array.from(this.shares.values()).map((s) => ({ ...s }));
    return targetKind ? all.filter((s) => s.targetKind === targetKind) : all;
  }

  async upsertShare(record: PirStatusShareRecord): Promise<void> {
    this.shares.set(`${record.targetKind}:${record.targetId}`, { ...record });
  }

  async deleteShare(targetKind: PirStatusShareTargetKind, targetId: string): Promise<void> {
    this.shares.delete(`${targetKind}:${targetId}`);
  }

  async clearAll(): Promise<void> {
    this.own = defaultOwnPirStatus();
    this.peers.clear();
    this.shares.clear();
  }
}
