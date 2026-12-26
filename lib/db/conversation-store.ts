import type { ExpiringTextCodec } from "@/lib/session/disappearing/ephemeral-bucket-cipher";

import type { IDatabase } from "./database-types";
import type { Conversation } from "./types";

/** peer_user_id prefix of a group's anchor row in `conversations` (never shown as a chat). */
export const GROUP_ANCHOR_PREFIX = "group:";

/** True for the anchor row of a group (not a 1:1 chat). */
export function isGroupAnchor(c: Pick<Conversation, "peerUserId">): boolean {
  return typeof c.peerUserId === "string" && c.peerUserId.startsWith(GROUP_ANCHOR_PREFIX);
}

/** Default page size for paginated conversation listing (PERF-41). */
export const DEFAULT_CONVERSATION_LIST_LIMIT = 100;

export type ConversationListOptions = {
  limit?: number;
  offset?: number;
  excludeGroupAnchors?: boolean;
};

export interface IConversationStore {
  upsert(conversation: Conversation): Promise<void>;
  /** Paginated list ordered by last_message_at DESC (default limit 100). */
  list?(options?: ConversationListOptions): Promise<Conversation[]>;
  listAll(): Promise<Conversation[]>;
  /** Number of conversations, without hydrating every row. */
  count(): Promise<number>;
  getByPeer(peerUserId: string): Promise<Conversation | null>;
  getById(id: string): Promise<Conversation | null>;
  /**
   * Make sure the parent row a group message needs exists (messages.conversation_id →
   * conversations.id, foreign keys ON). The anchor is keyed by the group id and uses
   * peer_user_id "group:<id>", so it never collides with a 1:1 chat of any member. An anchor left
   * by the old incoming-group path (peer_user_id = a sender) is converted. Optional: memory stores
   * have no foreign keys.
   */
  ensureGroupAnchor?(groupId: string): Promise<void>;
  /** Round 1b (history import rollback): remove a chat row that has no messages left. */
  deleteIfEmpty?(id: string): Promise<void>;
  /** FEAT-46 (Option A): persist explicit per-chat opt-in for identified delivery. */
  setAllowIdentifiedDelivery?(id: string, allowed: boolean): Promise<void>;
}

const CONVERSATION_COLUMNS =
  "id, peer_user_id, peer_username, peer_device_id, last_message_preview, last_message_at, unread_count, peer_server_domain, allow_identified_delivery";

type ConversationRow = {
  id: string;
  peer_user_id: string;
  peer_username: string;
  peer_device_id: string;
  last_message_preview: string;
  last_message_at: number;
  unread_count: number;
  peer_server_domain?: string | null;
  allow_identified_delivery?: number;
};

function mapRow(row: ConversationRow): Conversation {
  return {
    id: row.id,
    peerUserId: row.peer_user_id,
    peerUsername: row.peer_username,
    peerDeviceId: row.peer_device_id,
    lastMessagePreview: row.last_message_preview,
    lastMessageAt: row.last_message_at,
    unreadCount: row.unread_count,
    peerServerDomain: row.peer_server_domain ?? null,
    allowIdentifiedDelivery: row.allow_identified_delivery === 1,
  };
}

export class ConversationStore implements IConversationStore {
  private expiringCodec: ExpiringTextCodec | null;

  constructor(private readonly db: IDatabase, expiringCodec?: ExpiringTextCodec | null) {
    this.expiringCodec = expiringCodec ?? null;
  }

  /** Attach or update the time-bucket unsealer for disappearing previews (P2-02). */
  setExpiringCodec(codec: ExpiringTextCodec | null): void {
    this.expiringCodec = codec;
  }

  private unsealConv(row: ConversationRow): Conversation {
    const c = mapRow(row);
    if (this.expiringCodec && c.lastMessagePreview) {
      c.lastMessagePreview = this.expiringCodec.unsealPreview(c.id, c.lastMessagePreview);
    }
    return c;
  }

  async upsert(c: Conversation): Promise<void> {
    if (c.peerServerDomain) {
      await this.db.run(
        `INSERT INTO conversations (id, peer_user_id, peer_username, peer_device_id,
          last_message_preview, last_message_at, unread_count, peer_server_domain)
         VALUES (?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET
           peer_username = excluded.peer_username,
           peer_device_id = excluded.peer_device_id,
           last_message_preview = excluded.last_message_preview,
           last_message_at = excluded.last_message_at,
           unread_count = excluded.unread_count,
           peer_server_domain = COALESCE(excluded.peer_server_domain, conversations.peer_server_domain)`,
        [
          c.id,
          c.peerUserId,
          c.peerUsername,
          c.peerDeviceId,
          c.lastMessagePreview,
          c.lastMessageAt,
          c.unreadCount,
          c.peerServerDomain,
        ],
      );
      return;
    }
    await this.db.run(
      `INSERT INTO conversations (id, peer_user_id, peer_username, peer_device_id,
        last_message_preview, last_message_at, unread_count)
       VALUES (?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET
         peer_username = excluded.peer_username,
         peer_device_id = excluded.peer_device_id,
         last_message_preview = excluded.last_message_preview,
         last_message_at = excluded.last_message_at,
         unread_count = excluded.unread_count`,
      [
        c.id,
        c.peerUserId,
        c.peerUsername,
        c.peerDeviceId,
        c.lastMessagePreview,
        c.lastMessageAt,
        c.unreadCount,
      ],
    );
  }

  async list(options?: ConversationListOptions): Promise<Conversation[]> {
    const rawLimit = options?.limit ?? DEFAULT_CONVERSATION_LIST_LIMIT;
    const limit = Math.max(1, Math.min(500, Math.floor(rawLimit)));
    const offset = Math.max(0, Math.floor(options?.offset ?? 0));
    const where = options?.excludeGroupAnchors
      ? "WHERE peer_user_id NOT LIKE ?"
      : "";
    const params = options?.excludeGroupAnchors
      ? [`${GROUP_ANCHOR_PREFIX}%`, limit, offset]
      : [limit, offset];
    const rows = await this.db.getAll<ConversationRow>(
      `SELECT ${CONVERSATION_COLUMNS} FROM conversations ${where} ORDER BY last_message_at DESC, id DESC LIMIT ? OFFSET ?`,
      params,
    );
    return rows.map((r) => this.unsealConv(r));
  }

  async listAll(): Promise<Conversation[]> {
    const rows = await this.db.getAll<ConversationRow>(
      `SELECT ${CONVERSATION_COLUMNS} FROM conversations ORDER BY last_message_at DESC`,
    );
    return rows.map((r) => this.unsealConv(r));
  }

  async count(): Promise<number> {
    const row = await this.db.getFirst<{ c: number }>(
      `SELECT COUNT(*) AS c FROM conversations`,
    );
    return row?.c ?? 0;
  }

  async getByPeer(peerUserId: string): Promise<Conversation | null> {
    const row = await this.db.getFirst<ConversationRow>(
      `SELECT ${CONVERSATION_COLUMNS} FROM conversations WHERE peer_user_id = ?`,
      [peerUserId],
    );
    return row ? this.unsealConv(row) : null;
  }

  async getById(id: string): Promise<Conversation | null> {
    const row = await this.db.getFirst<ConversationRow>(
      `SELECT ${CONVERSATION_COLUMNS} FROM conversations WHERE id = ?`,
      [id],
    );
    return row ? this.unsealConv(row) : null;
  }

  async deleteIfEmpty(id: string): Promise<void> {
    await this.db.run(
      `DELETE FROM conversations WHERE id = ? AND NOT EXISTS (SELECT 1 FROM messages WHERE conversation_id = ?)`,
      [id, id],
    );
  }

  async ensureGroupAnchor(groupId: string): Promise<void> {
    const anchor = GROUP_ANCHOR_PREFIX + groupId;
    await this.db.run(
      `UPDATE conversations SET peer_user_id = ?, peer_username = 'group', peer_device_id = 'group'
        WHERE id = ? AND peer_user_id <> ?`,
      [anchor, groupId, anchor],
    );
    await this.db.run(
      `INSERT OR IGNORE INTO conversations (id, peer_user_id, peer_username, peer_device_id,
         last_message_preview, last_message_at, unread_count)
       VALUES (?, ?, 'group', 'group', '', 0, 0)`,
      [groupId, anchor],
    );
  }

  async setAllowIdentifiedDelivery(id: string, allowed: boolean): Promise<void> {
    await this.db.run(
      "UPDATE conversations SET allow_identified_delivery = ? WHERE id = ?",
      [allowed ? 1 : 0, id],
    );
  }
}
