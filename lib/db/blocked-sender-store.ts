import type { IDatabase } from "./database-types";

export type BlockedSender = {
  senderKey: string;
  senderUserId?: string;
  senderUsername?: string;
  senderDeviceId?: string;
  blockedAtMs: number;
};

export type BlockSenderInput = {
  senderUserId?: string;
  senderDeviceId?: string;
  senderUsername?: string;
  blockedAtMs?: number;
};

export type SenderLookup = {
  senderUserId?: string;
  senderDeviceId?: string;
};

export interface IBlockedSenderStore {
  block(input: BlockSenderInput): Promise<BlockedSender>;
  unblock(senderKey: string): Promise<void>;
  isBlocked(sender: SenderLookup): Promise<boolean>;
  list(): Promise<BlockedSender[]>;
}

/**
 * Canonical key for a sender across message requests and block lists.
 * Prefers `senderUserId` so blocking a user covers all of their devices,
 * falling back to `senderDeviceId` when only a device id is present.
 */
export function normalizeBlockedSenderKey(sender: SenderLookup): string {
  const uid = sender.senderUserId?.trim().toLowerCase();
  if (uid) return `user:${uid}`;
  const did = sender.senderDeviceId?.trim().toLowerCase();
  if (did) return `device:${did}`;
  throw new Error("Blocked sender requires senderUserId or senderDeviceId");
}

const BLOCKED_SENDER_COLUMNS =
  "sender_key, sender_user_id, sender_username, sender_device_id, blocked_at_ms";

type Row = {
  sender_key: string;
  sender_user_id: string | null;
  sender_username: string | null;
  sender_device_id: string | null;
  blocked_at_ms: number;
};

function mapRow(row: Row): BlockedSender {
  return {
    senderKey: row.sender_key,
    senderUserId: row.sender_user_id ?? undefined,
    senderUsername: row.sender_username ?? undefined,
    senderDeviceId: row.sender_device_id ?? undefined,
    blockedAtMs: row.blocked_at_ms,
  };
}

export class SqlBlockedSenderStore implements IBlockedSenderStore {
  constructor(private readonly db: IDatabase) {}

  async block(input: BlockSenderInput): Promise<BlockedSender> {
    const senderKey = normalizeBlockedSenderKey(input);
    const senderUserId = input.senderUserId?.trim() || null;
    const senderUsername = input.senderUsername?.trim() || null;
    const senderDeviceId = input.senderDeviceId?.trim() || null;
    const blockedAtMs = input.blockedAtMs ?? Date.now();

    await this.db.run(
      `INSERT INTO blocked_senders (
        sender_key, sender_user_id, sender_username, sender_device_id, blocked_at_ms
      ) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(sender_key) DO UPDATE SET
        sender_user_id = COALESCE(excluded.sender_user_id, blocked_senders.sender_user_id),
        sender_username = COALESCE(excluded.sender_username, blocked_senders.sender_username),
        sender_device_id = COALESCE(excluded.sender_device_id, blocked_senders.sender_device_id),
        blocked_at_ms = excluded.blocked_at_ms`,
      [senderKey, senderUserId, senderUsername, senderDeviceId, blockedAtMs],
    );

    const row = await this.db.getFirst<Row>(
      `SELECT ${BLOCKED_SENDER_COLUMNS} FROM blocked_senders WHERE sender_key = ?`,
      [senderKey],
    );
    return row
      ? mapRow(row)
      : {
          senderKey,
          senderUserId: senderUserId ?? undefined,
          senderUsername: senderUsername ?? undefined,
          senderDeviceId: senderDeviceId ?? undefined,
          blockedAtMs,
        };
  }

  async unblock(senderKey: string): Promise<void> {
    await this.db.run(`DELETE FROM blocked_senders WHERE sender_key = ?`, [
      senderKey,
    ]);
  }

  async isBlocked(sender: SenderLookup): Promise<boolean> {
    const uid = sender.senderUserId?.trim().toLowerCase() || null;
    const did = sender.senderDeviceId?.trim().toLowerCase() || null;
    if (!uid && !did) return false;

    const clauses: string[] = [];
    const params: string[] = [];
    if (uid) {
      clauses.push("sender_key = ?", "LOWER(sender_user_id) = ?");
      params.push(`user:${uid}`, uid);
    }
    if (did) {
      clauses.push("sender_key = ?", "LOWER(sender_device_id) = ?");
      params.push(`device:${did}`, did);
    }

    const row = await this.db.getFirst<{ found: number }>(
      `SELECT 1 AS found FROM blocked_senders WHERE ${clauses.join(" OR ")} LIMIT 1`,
      params,
    );
    return row !== null;
  }

  async list(): Promise<BlockedSender[]> {
    const rows = await this.db.getAll<Row>(
      `SELECT ${BLOCKED_SENDER_COLUMNS} FROM blocked_senders ORDER BY blocked_at_ms DESC`,
    );
    return rows.map(mapRow);
  }
}

export class MemoryBlockedSenderStore implements IBlockedSenderStore {
  private readonly rows = new Map<string, BlockedSender>();

  async block(input: BlockSenderInput): Promise<BlockedSender> {
    const senderKey = normalizeBlockedSenderKey(input);
    const existing = this.rows.get(senderKey);
    const entry: BlockedSender = {
      senderKey,
      senderUserId: input.senderUserId?.trim() || existing?.senderUserId,
      senderUsername: input.senderUsername?.trim() || existing?.senderUsername,
      senderDeviceId: input.senderDeviceId?.trim() || existing?.senderDeviceId,
      blockedAtMs: input.blockedAtMs ?? Date.now(),
    };
    this.rows.set(senderKey, entry);
    return { ...entry };
  }

  async unblock(senderKey: string): Promise<void> {
    this.rows.delete(senderKey);
  }

  async isBlocked(sender: SenderLookup): Promise<boolean> {
    const uid = sender.senderUserId?.trim().toLowerCase() || null;
    const did = sender.senderDeviceId?.trim().toLowerCase() || null;
    if (!uid && !did) return false;

    for (const row of this.rows.values()) {
      if (uid && (row.senderKey === `user:${uid}` || row.senderUserId?.toLowerCase() === uid)) {
        return true;
      }
      if (did && (row.senderKey === `device:${did}` || row.senderDeviceId?.toLowerCase() === did)) {
        return true;
      }
    }
    return false;
  }

  async list(): Promise<BlockedSender[]> {
    return [...this.rows.values()]
      .map((r) => ({ ...r }))
      .sort((a, b) => b.blockedAtMs - a.blockedAtMs);
  }
}
