import type { IDatabase } from "@/lib/db/database-types";
import {
  DEFAULT_PROFILE_VISIBILITY,
  type ProfileVisibility,
} from "@/lib/protocol/profile-payload";

export type PeerProfilePhotoState = "pending" | "ready" | "failed" | "none" | "deferred";
export type ProfileShareTargetKind = "user" | "own_device";
export type ProfileShareState = "pending" | "sent" | "revoke_pending";

export interface OwnProfilePhotoRecord {
  visibility: ProfileVisibility;
  shareName: boolean;
  profileKey: Uint8Array | null;
  versionId: string | null;
  blobId: string | null;
  blobSha256: Uint8Array | null;
  blobSize: number | null;
  serverDomain: string | null;
  downloadToken: string | null;
  rev: number;
  authorDeviceId: string | null;
  cipherPath: string | null;
  preview: Uint8Array | null;
  pendingUpload: boolean;
  pendingRotation: boolean;
  updatedAt: number;
}

export interface PeerProfilePhotoRecord {
  userId: string;
  profileKey: Uint8Array | null;
  versionId: string | null;
  blobId: string | null;
  rev: number;
  senderDeviceId: string | null;
  serverDomain: string | null;
  downloadToken: string | null;
  blobSha256: Uint8Array | null;
  blobSize: number | null;
  cipherPath: string | null;
  preview: Uint8Array | null;
  displayName: string | null;
  state: PeerProfilePhotoState;
  updatedAt: number;
}

export interface ProfileKeyShareRecord {
  targetKind: ProfileShareTargetKind;
  targetId: string;
  rev: number;
  state: ProfileShareState;
  updatedAt: number;
}

export interface IProfilePhotoStore {
  getOwn(): Promise<OwnProfilePhotoRecord>;
  saveOwn(next: OwnProfilePhotoRecord): Promise<void>;
  getPeer(userId: string): Promise<PeerProfilePhotoRecord | null>;
  listPeers(): Promise<PeerProfilePhotoRecord[]>;
  upsertPeer(record: PeerProfilePhotoRecord): Promise<void>;
  deletePeer(userId: string): Promise<void>;
  listShares(targetKind?: ProfileShareTargetKind): Promise<ProfileKeyShareRecord[]>;
  upsertShare(record: ProfileKeyShareRecord): Promise<void>;
  deleteShare(targetKind: ProfileShareTargetKind, targetId: string): Promise<void>;
  clearAll(): Promise<void>;
}

export function defaultOwnProfilePhoto(now = 0): OwnProfilePhotoRecord {
  return {
    visibility: DEFAULT_PROFILE_VISIBILITY,
    shareName: false,
    profileKey: null,
    versionId: null,
    blobId: null,
    blobSha256: null,
    blobSize: null,
    serverDomain: null,
    downloadToken: null,
    rev: 0,
    authorDeviceId: null,
    cipherPath: null,
    preview: null,
    pendingUpload: false,
    pendingRotation: false,
    updatedAt: now,
  };
}

function asBytes(v: Uint8Array | null | undefined): Uint8Array | null {
  if (!v) return null;
  return v instanceof Uint8Array ? new Uint8Array(v) : new Uint8Array(v as ArrayLike<number>);
}

type OwnRow = {
  visibility: string;
  share_name: number;
  profile_key: Uint8Array | null;
  version_id: string | null;
  blob_id: string | null;
  blob_sha256: Uint8Array | null;
  blob_size: number | null;
  server_domain: string | null;
  download_token: string | null;
  rev: number;
  author_device_id: string | null;
  cipher_path: string | null;
  preview: Uint8Array | null;
  pending_upload: number;
  pending_rotation: number;
  updated_at: number;
};

type PeerRow = {
  user_id: string;
  profile_key: Uint8Array | null;
  version_id: string | null;
  blob_id: string | null;
  rev: number;
  sender_device_id: string | null;
  server_domain: string | null;
  download_token: string | null;
  blob_sha256: Uint8Array | null;
  blob_size: number | null;
  cipher_path: string | null;
  preview: Uint8Array | null;
  display_name: string | null;
  state: string;
  updated_at: number;
};

type ShareRow = {
  target_kind: string;
  target_id: string;
  rev: number;
  state: string;
  updated_at: number;
};

function mapPeer(r: PeerRow): PeerProfilePhotoRecord {
  return {
    userId: r.user_id,
    profileKey: asBytes(r.profile_key),
    versionId: r.version_id,
    blobId: r.blob_id,
    rev: r.rev,
    senderDeviceId: r.sender_device_id,
    serverDomain: r.server_domain,
    downloadToken: r.download_token,
    blobSha256: asBytes(r.blob_sha256),
    blobSize: r.blob_size,
    cipherPath: r.cipher_path,
    preview: asBytes(r.preview),
    displayName: r.display_name,
    state: r.state as PeerProfilePhotoState,
    updatedAt: r.updated_at,
  };
}

export class SqlProfilePhotoStore implements IProfilePhotoStore {
  constructor(private readonly db: IDatabase) {}

  async getOwn(): Promise<OwnProfilePhotoRecord> {
    const row = await this.db.getFirst<OwnRow>(
      `SELECT visibility, share_name, profile_key, version_id, blob_id, blob_sha256, blob_size,
              server_domain, download_token, rev, author_device_id, cipher_path, preview,
              pending_upload, pending_rotation, updated_at
       FROM own_profile_photo WHERE id = 1`,
    );
    if (!row) return defaultOwnProfilePhoto();
    return {
      visibility: row.visibility as ProfileVisibility,
      shareName: row.share_name === 1,
      profileKey: asBytes(row.profile_key),
      versionId: row.version_id,
      blobId: row.blob_id,
      blobSha256: asBytes(row.blob_sha256),
      blobSize: row.blob_size,
      serverDomain: row.server_domain,
      downloadToken: row.download_token,
      rev: row.rev,
      authorDeviceId: row.author_device_id,
      cipherPath: row.cipher_path,
      preview: asBytes(row.preview),
      pendingUpload: row.pending_upload === 1,
      pendingRotation: row.pending_rotation === 1,
      updatedAt: row.updated_at,
    };
  }

  async saveOwn(next: OwnProfilePhotoRecord): Promise<void> {
    await this.db.run(
      `INSERT OR REPLACE INTO own_profile_photo (
        id, visibility, share_name, profile_key, version_id, blob_id, blob_sha256, blob_size,
        server_domain, download_token, rev, author_device_id, cipher_path, preview,
        pending_upload, pending_rotation, updated_at
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        next.visibility,
        next.shareName ? 1 : 0,
        next.profileKey,
        next.versionId,
        next.blobId,
        next.blobSha256,
        next.blobSize,
        next.serverDomain,
        next.downloadToken,
        next.rev,
        next.authorDeviceId,
        next.cipherPath,
        next.preview,
        next.pendingUpload ? 1 : 0,
        next.pendingRotation ? 1 : 0,
        next.updatedAt,
      ],
    );
  }

  async getPeer(userId: string): Promise<PeerProfilePhotoRecord | null> {
    const row = await this.db.getFirst<PeerRow>(
      `SELECT user_id, profile_key, version_id, blob_id, rev, sender_device_id, server_domain,
              download_token, blob_sha256, blob_size, cipher_path, preview, display_name, state, updated_at
       FROM peer_profile_photos WHERE user_id = ?`,
      [userId],
    );
    return row ? mapPeer(row) : null;
  }

  async listPeers(): Promise<PeerProfilePhotoRecord[]> {
    const rows = await this.db.getAll<PeerRow>(
      `SELECT user_id, profile_key, version_id, blob_id, rev, sender_device_id, server_domain,
              download_token, blob_sha256, blob_size, cipher_path, preview, display_name, state, updated_at
       FROM peer_profile_photos`,
    );
    return rows.map(mapPeer);
  }

  async upsertPeer(record: PeerProfilePhotoRecord): Promise<void> {
    await this.db.run(
      `INSERT OR REPLACE INTO peer_profile_photos (
        user_id, profile_key, version_id, blob_id, rev, sender_device_id, server_domain,
        download_token, blob_sha256, blob_size, cipher_path, preview, display_name, state, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        record.userId,
        record.profileKey,
        record.versionId,
        record.blobId,
        record.rev,
        record.senderDeviceId,
        record.serverDomain,
        record.downloadToken,
        record.blobSha256,
        record.blobSize,
        record.cipherPath,
        record.preview,
        record.displayName,
        record.state,
        record.updatedAt,
      ],
    );
  }

  async deletePeer(userId: string): Promise<void> {
    await this.db.run(`DELETE FROM peer_profile_photos WHERE user_id = ?`, [userId]);
  }

  async listShares(targetKind?: ProfileShareTargetKind): Promise<ProfileKeyShareRecord[]> {
    const rows = targetKind
      ? await this.db.getAll<ShareRow>(
          `SELECT target_kind, target_id, rev, state, updated_at FROM profile_key_shares WHERE target_kind = ?`,
          [targetKind],
        )
      : await this.db.getAll<ShareRow>(
          `SELECT target_kind, target_id, rev, state, updated_at FROM profile_key_shares`,
        );
    return rows.map((r: ShareRow) => ({
      targetKind: r.target_kind as ProfileShareTargetKind,
      targetId: r.target_id,
      rev: r.rev,
      state: r.state as ProfileShareState,
      updatedAt: r.updated_at,
    }));
  }

  async upsertShare(record: ProfileKeyShareRecord): Promise<void> {
    await this.db.run(
      `INSERT OR REPLACE INTO profile_key_shares (target_kind, target_id, rev, state, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
      [record.targetKind, record.targetId, record.rev, record.state, record.updatedAt],
    );
  }

  async deleteShare(targetKind: ProfileShareTargetKind, targetId: string): Promise<void> {
    await this.db.run(
      `DELETE FROM profile_key_shares WHERE target_kind = ? AND target_id = ?`,
      [targetKind, targetId],
    );
  }

  async clearAll(): Promise<void> {
    await this.db.run(`DELETE FROM own_profile_photo`);
    await this.db.run(`DELETE FROM peer_profile_photos`);
    await this.db.run(`DELETE FROM profile_key_shares`);
  }
}

export class MemoryProfilePhotoStore implements IProfilePhotoStore {
  private own: OwnProfilePhotoRecord = defaultOwnProfilePhoto();
  private peers = new Map<string, PeerProfilePhotoRecord>();
  private shares = new Map<string, ProfileKeyShareRecord>();

  async getOwn(): Promise<OwnProfilePhotoRecord> {
    return {
      ...this.own,
      profileKey: asBytes(this.own.profileKey),
      blobSha256: asBytes(this.own.blobSha256),
      preview: asBytes(this.own.preview),
    };
  }

  async saveOwn(next: OwnProfilePhotoRecord): Promise<void> {
    this.own = {
      ...next,
      profileKey: asBytes(next.profileKey),
      blobSha256: asBytes(next.blobSha256),
      preview: asBytes(next.preview),
    };
  }

  async getPeer(userId: string): Promise<PeerProfilePhotoRecord | null> {
    const p = this.peers.get(userId);
    if (!p) return null;
    return {
      ...p,
      profileKey: asBytes(p.profileKey),
      blobSha256: asBytes(p.blobSha256),
      preview: asBytes(p.preview),
    };
  }

  async listPeers(): Promise<PeerProfilePhotoRecord[]> {
    return Array.from(this.peers.keys()).map((id) => {
      const p = this.peers.get(id)!;
      return {
        ...p,
        profileKey: asBytes(p.profileKey),
        blobSha256: asBytes(p.blobSha256),
        preview: asBytes(p.preview),
      };
    });
  }

  async upsertPeer(record: PeerProfilePhotoRecord): Promise<void> {
    this.peers.set(record.userId, {
      ...record,
      profileKey: asBytes(record.profileKey),
      blobSha256: asBytes(record.blobSha256),
      preview: asBytes(record.preview),
    });
  }

  async deletePeer(userId: string): Promise<void> {
    this.peers.delete(userId);
  }

  async listShares(targetKind?: ProfileShareTargetKind): Promise<ProfileKeyShareRecord[]> {
    const out: ProfileKeyShareRecord[] = [];
    for (const s of this.shares.values()) {
      if (!targetKind || s.targetKind === targetKind) out.push({ ...s });
    }
    return out;
  }

  async upsertShare(record: ProfileKeyShareRecord): Promise<void> {
    this.shares.set(`${record.targetKind}:${record.targetId}`, { ...record });
  }

  async deleteShare(targetKind: ProfileShareTargetKind, targetId: string): Promise<void> {
    this.shares.delete(`${targetKind}:${targetId}`);
  }

  async clearAll(): Promise<void> {
    this.own = defaultOwnProfilePhoto();
    this.peers.clear();
    this.shares.clear();
  }
}
