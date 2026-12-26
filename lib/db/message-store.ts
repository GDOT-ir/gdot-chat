import { MESSAGE_FULL_SELECT, MESSAGE_LIST_COLUMNS, MESSAGE_LIST_SELECT } from "./message-list-columns";
import type { IDatabase } from "./database-types";
import { isMediaMessageKind, type LocalMessage, type MessageStatus } from "./types";
import type { ExpiringTextCodec } from "@/lib/session/disappearing/ephemeral-bucket-cipher";

import { GROUP_ANCHOR_PREFIX } from "./conversation-store";
import { normalizeSearchText } from "./search-normalize";

export interface IMessageStore {
  insert(message: LocalMessage): Promise<void>;
  /**
   * Oldest-first page for a conversation (newest at the end).
   * `before` is an exclusive createdAt cursor (load older than this).
   */
  listByConversation(
    conversationId: string,
    limit: number,
    before?: number,
  ): Promise<LocalMessage[]>;
  updateStatus(id: string, status: MessageStatus): Promise<void>;
  updateServerEnvelopeId(id: string, serverEnvelopeId: string): Promise<void>;
  updateAttachmentId(id: string, attachmentId: string): Promise<void>;
  /** P2-02: update stored plaintext (e.g. sealing/re-sealing disappearing messages). */
  updatePlaintext?(id: string, plaintext: string): Promise<void>;
  getById(id: string): Promise<LocalMessage | null>;
  getByClientId(clientId: string): Promise<LocalMessage | null>;
  getByServerEnvelopeId(serverEnvelopeId: string): Promise<LocalMessage | null>;
  /** Round 6: remove one message row (disappearing messages). */
  delete(id: string): Promise<void>;
  /** PERF-07 / PERF-28: full-text search (FTS5 trigram for >= 3 code points, FTS5 unicode61 word-prefix for 1-2 chars), newest-first. */
  searchMessages(options: SearchMessagesOptions): Promise<LocalMessage[]>;
}

export interface SearchMessagesOptions {
  query: string;
  conversationId?: string;
  limit?: number;
  offset?: number;
}

const DEFAULT_SEARCH_LIMIT = 50;
const MAX_SEARCH_LIMIT = 200;
const MESSAGE_LIST_SELECT_M = MESSAGE_LIST_COLUMNS.map((c) => `m.${c}`).join(", ");

/** Escape a user query as an FTS5 phrase literal so operators/punctuation cannot cause syntax errors. */
export function buildFts5PhraseQuery(term: string): string {
  return `"${term.replace(/"/g, '""')}"`;
}

/** Escape a 1-2 code point query as an FTS5 word-prefix literal for messages_fts_words. */
export function buildFts5PrefixQuery(term: string): string {
  return `"${term.replace(/"/g, '""')}"*`;
}

/** Escape LIKE wildcards (\\, %, _) for the 1-2 character fallback query. */
export function escapeLikePattern(term: string): string {
  return `%${term.replace(/[\\\%_]/g, (ch) => `\\${ch}`)}%`;
}

type MessageRow = {
  id: string;
  client_id: string;
  conversation_id: string;
  direction: string;
  kind: string | null;
  plaintext: string;
  ciphertext?: Uint8Array | null;
  message_type?: number | null;
  status: string;
  sender_device_id: string;
  sender_user_id: string | null;
  server_envelope_id: string | null;
  created_at: number;
  attachment_id: string | null;
  delivery_transport?: string | null;
};

function mapRow(row: MessageRow): LocalMessage {
  const kind: LocalMessage["kind"] =
    isMediaMessageKind(row.kind) || row.kind === "system" ? row.kind : "text";
  return {
    id: row.id,
    clientId: row.client_id,
    conversationId: row.conversation_id,
    direction: row.direction as LocalMessage["direction"],
    kind,
    plaintext: row.plaintext,
    ciphertext: row.ciphertext ?? undefined,
    messageType:
      row.message_type === 2 || row.message_type === 3 || row.message_type === 4
        ? (row.message_type as 2 | 3 | 4)
        : undefined,
    status: row.status as LocalMessage["status"],
    senderDeviceId: row.sender_device_id,
    senderUserId: row.sender_user_id ?? undefined,
    serverEnvelopeId: row.server_envelope_id ?? undefined,
    createdAt: row.created_at,
    attachmentId: row.attachment_id ?? undefined,
    deliveryTransport: row.delivery_transport === "mesh" ? "mesh" : "server",
  };
}

export class MessageStore implements IMessageStore {
  private expiringCodec: ExpiringTextCodec | null;

  constructor(private readonly db: IDatabase, expiringCodec?: ExpiringTextCodec | null) {
    this.expiringCodec = expiringCodec ?? null;
  }

  /** Attach or update the time-bucket unsealer for disappearing messages (P2-02). */
  setExpiringCodec(codec: ExpiringTextCodec | null): void {
    this.expiringCodec = codec;
  }

  private unsealList(rows: MessageRow[]): LocalMessage[] {
    const out: LocalMessage[] = [];
    for (const row of rows) {
      const mapped = mapRow(row);
      if (this.expiringCodec) {
        const plain = this.expiringCodec.unsealMessage(mapped.id, mapped.plaintext);
        if (plain === null) continue;
        mapped.plaintext = plain;
      }
      out.push(mapped);
    }
    return out;
  }

  private unsealSingle(row: MessageRow | null): LocalMessage | null {
    if (!row) return null;
    const mapped = mapRow(row);
    if (this.expiringCodec) {
      const plain = this.expiringCodec.unsealMessage(mapped.id, mapped.plaintext);
      mapped.plaintext = plain === null ? "" : plain;
    }
    return mapped;
  }

  /**
   * Group messages live in `messages` with conversation_id = group id, and the foreign key needs a
   * parent row in `conversations`. Create that anchor (peer_user_id "group:<id>") when the id is a
   * known group and the parent is missing; convert an anchor left by the old path. No-op for 1:1.
   */
  private async ensureGroupParent(conversationId: string): Promise<void> {
    const parent = await this.db.getFirst<{ id: string }>(`SELECT id FROM conversations WHERE id = ?`, [conversationId]);
    const anchor = GROUP_ANCHOR_PREFIX + conversationId;
    if (parent) {
      await this.db.run(
        `UPDATE conversations SET peer_user_id = ?, peer_username = 'group', peer_device_id = 'group'
          WHERE id = ? AND peer_user_id <> ? AND id IN (SELECT id FROM local_groups)`,
        [anchor, conversationId, anchor],
      );
      return;
    }
    await this.db.run(
      `INSERT OR IGNORE INTO conversations (id, peer_user_id, peer_username, peer_device_id,
         last_message_preview, last_message_at, unread_count)
       SELECT id, ?, 'group', 'group', '', 0, 0 FROM local_groups WHERE id = ?`,
      [anchor, conversationId],
    );
  }

  async insert(m: LocalMessage): Promise<void> {
    await this.ensureGroupParent(m.conversationId);
    const baseParams = [
      m.id,
      m.clientId,
      m.conversationId,
      m.direction,
      m.kind ?? "text",
      m.plaintext,
      m.ciphertext ?? null,
      m.messageType ?? null,
      m.status,
      m.senderDeviceId,
      m.senderUserId ?? null,
      m.serverEnvelopeId ?? null,
      m.createdAt,
      m.attachmentId ?? null,
    ];
    try {
      await this.db.run(
        `INSERT INTO messages (id, client_id, conversation_id, direction, kind, plaintext,
          ciphertext, message_type, status, sender_device_id, sender_user_id, server_envelope_id, created_at, attachment_id, delivery_transport)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [...baseParams, m.deliveryTransport ?? "server"],
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("delivery_transport")) {
        await this.db.run(
          `INSERT INTO messages (id, client_id, conversation_id, direction, kind, plaintext,
            ciphertext, message_type, status, sender_device_id, sender_user_id, server_envelope_id, created_at, attachment_id)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          baseParams,
        );
        return;
      }
      throw err;
    }
  }

  async listByConversation(
    conversationId: string,
    limit: number,
    before?: number,
  ): Promise<LocalMessage[]> {
    const runSelect = (cols: string) =>
      before
        ? this.db.getAll<MessageRow>(
            `SELECT ${cols} FROM messages
             WHERE conversation_id = ? AND created_at < ?
             ORDER BY created_at DESC LIMIT ?`,
            [conversationId, before, limit],
          )
        : this.db.getAll<MessageRow>(
            `SELECT ${cols} FROM messages
             WHERE conversation_id = ?
             ORDER BY created_at DESC LIMIT ?`,
            [conversationId, limit],
          );
    let rows: MessageRow[];
    try {
      rows = await runSelect(MESSAGE_LIST_SELECT);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("delivery_transport")) {
        rows = await runSelect(MESSAGE_LIST_SELECT.replace(", delivery_transport", ""));
      } else {
        throw err;
      }
    }
    // SQL is DESC (newest first); reverse to oldest-first for bottom-anchored FlashList.
    return this.unsealList(rows).reverse();
  }

  async updateStatus(id: string, status: MessageStatus): Promise<void> {
    await this.db.run(`UPDATE messages SET status = ? WHERE id = ?`, [
      status,
      id,
    ]);
  }

  async updateServerEnvelopeId(
    id: string,
    serverEnvelopeId: string,
  ): Promise<void> {
    await this.db.run(
      `UPDATE messages SET server_envelope_id = ? WHERE id = ?`,
      [serverEnvelopeId, id],
    );
  }

  async updateAttachmentId(id: string, attachmentId: string): Promise<void> {
    await this.db.run(`UPDATE messages SET attachment_id = ? WHERE id = ?`, [
      attachmentId,
      id,
    ]);
  }

  async updatePlaintext(id: string, plaintext: string): Promise<void> {
    await this.db.run("UPDATE messages SET plaintext = ? WHERE id = ?", [
      plaintext,
      id,
    ]);
  }

  async delete(id: string): Promise<void> {
    await this.db.run(`DELETE FROM messages WHERE id = ?`, [id]);
  }

  async getById(id: string): Promise<LocalMessage | null> {
    const row = await this.db.getFirst<MessageRow>(
      `SELECT ${MESSAGE_FULL_SELECT} FROM messages WHERE id = ?`,
      [id],
    );
    return this.unsealSingle(row);
  }

  async getByClientId(clientId: string): Promise<LocalMessage | null> {
    const row = await this.db.getFirst<MessageRow>(
      `SELECT ${MESSAGE_FULL_SELECT} FROM messages WHERE client_id = ?`,
      [clientId],
    );
    return this.unsealSingle(row);
  }

  async getByServerEnvelopeId(
    serverEnvelopeId: string,
  ): Promise<LocalMessage | null> {
    const row = await this.db.getFirst<MessageRow>(
      `SELECT ${MESSAGE_FULL_SELECT} FROM messages WHERE server_envelope_id = ?`,
      [serverEnvelopeId],
    );
    return this.unsealSingle(row);
  }

  async searchMessages(options: SearchMessagesOptions): Promise<LocalMessage[]> {
    const trimmed = normalizeSearchText(options.query);
    if (trimmed.length === 0) return [];

    const rawLimit = options.limit ?? DEFAULT_SEARCH_LIMIT;
    const limit = Number.isFinite(rawLimit)
      ? Math.min(MAX_SEARCH_LIMIT, Math.max(1, Math.floor(rawLimit)))
      : DEFAULT_SEARCH_LIMIT;
    const rawOffset = options.offset ?? 0;
    const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.floor(rawOffset)) : 0;

    const codePointCount = [...trimmed].length;
    const conversationId = options.conversationId;

    const runQuery = (cols: string) => {
      if (codePointCount >= 3) {
        const ftsQuery = buildFts5PhraseQuery(trimmed);
        return conversationId !== undefined
          ? this.db.getAll<MessageRow>(
              `SELECT ${cols} FROM messages_fts
               JOIN messages m ON m.rowid = messages_fts.rowid
               WHERE messages_fts MATCH ? AND m.conversation_id = ?
               ORDER BY m.created_at DESC, m.rowid DESC
               LIMIT ? OFFSET ?`,
              [ftsQuery, conversationId, limit, offset],
            )
          : this.db.getAll<MessageRow>(
              `SELECT ${cols} FROM messages_fts
               JOIN messages m ON m.rowid = messages_fts.rowid
               WHERE messages_fts MATCH ?
               ORDER BY m.created_at DESC, m.rowid DESC
               LIMIT ? OFFSET ?`,
              [ftsQuery, limit, offset],
            );
      }
      const prefixQuery = buildFts5PrefixQuery(trimmed);
      return conversationId !== undefined
        ? this.db.getAll<MessageRow>(
            `SELECT ${cols} FROM messages_fts_words
             JOIN messages m ON m.rowid = messages_fts_words.rowid
             WHERE messages_fts_words MATCH ? AND m.conversation_id = ?
             ORDER BY m.created_at DESC, m.rowid DESC
             LIMIT ? OFFSET ?`,
            [prefixQuery, conversationId, limit, offset],
          )
        : this.db.getAll<MessageRow>(
            `SELECT ${cols} FROM messages_fts_words
             JOIN messages m ON m.rowid = messages_fts_words.rowid
             WHERE messages_fts_words MATCH ?
             ORDER BY m.created_at DESC, m.rowid DESC
             LIMIT ? OFFSET ?`,
            [prefixQuery, limit, offset],
          );
    };

    let rows: MessageRow[];
    try {
      rows = await runQuery(MESSAGE_LIST_SELECT_M);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("delivery_transport")) {
        rows = await runQuery(MESSAGE_LIST_SELECT_M.replace(", m.delivery_transport", ""));
      } else {
        throw err;
      }
    }
    return this.unsealList(rows);
  }
}
