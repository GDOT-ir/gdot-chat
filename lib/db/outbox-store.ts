import type { IDatabase } from "./database-types";

export type OutboxPayloadKind = "text" | "media";
export type OutboxStatus = "pending" | "waiting_for_group_key" | "waiting_for_peer_key";

export type OutboxEntry = {
  clientMessageId: string;
  localMessageId: string;
  conversationId: string;
  peerUserId: string;
  peerDeviceId: string;
  /** Text body, or serialized MediaPayload JSON for media. */
  plaintext: string;
  payloadKind: OutboxPayloadKind;
  mediaAttachmentId?: string;
  mediaBlobCached: boolean;
  /** When set, this outbox row is a group (Sender Keys) send. */
  groupId?: string;
  /** SEC-89: 'pending' for normal retry/receipt tracking; 'waiting_for_group_key' while held for sealed delivery after removal. */
  status?: OutboxStatus;
  createdAt: number;
  expiresAt: number;
  resendCount: number;
  lastResentAt?: number;
  receiptedAt?: number;
};

export type OutboxMetadata = Omit<OutboxEntry, "plaintext">;

export type OutboxUpsertInput = Omit<
  OutboxEntry,
  "resendCount" | "receiptedAt" | "lastResentAt" | "payloadKind" | "mediaBlobCached"
> & {
  resendCount?: number;
  payloadKind?: OutboxPayloadKind;
  mediaBlobCached?: boolean;
  mediaAttachmentId?: string;
  groupId?: string;
  status?: OutboxStatus;
};

export interface IOutboxStore {
  upsertPending(entry: OutboxUpsertInput): Promise<void>;
  markReceipted(clientMessageId: string, at: number): Promise<boolean>;
  listPendingForPeerDevice(peerDeviceId: string, now: number): Promise<OutboxEntry[]>;
  listPendingForConversation(conversationId: string, now: number): Promise<OutboxEntry[]>;
  listPendingGroups(now: number): Promise<OutboxEntry[]>;
  /** PERF-36: lightweight queue scans omitting plaintext until actually sending. */
  listPendingMetadataForPeerDevice(peerDeviceId: string, now: number): Promise<OutboxMetadata[]>;
  listPendingMetadataForConversation(conversationId: string, now: number): Promise<OutboxMetadata[]>;
  listPendingGroupMetadata(now: number): Promise<OutboxMetadata[]>;
  /** SEC-89: rows held waiting for a rotated group delivery key, strictly ordered oldest-first. */
  listWaitingForGroupKey?(groupId: string, now: number): Promise<OutboxEntry[]>;
  listWaitingGroupKeyIds?(now: number): Promise<string[]>;
  /** SEC-91: 1:1 rows held waiting for a peer sealed delivery key/capability, strictly ordered oldest-first. */
  listWaitingForPeerKey?(conversationId: string, now: number): Promise<OutboxEntry[]>;
  listWaitingPeerKeyConversationIds?(now: number): Promise<string[]>;
  incrementResend(clientMessageId: string, at: number): Promise<number>;
  updateMediaAttachment(
    clientMessageId: string,
    attachmentId: string,
    blobCached: boolean,
  ): Promise<void>;
  purgeExpired(now: number): Promise<number>;
  purgeReceipted(): Promise<number>;
  trimConversation(conversationId: string, maxPending: number): Promise<number>;
  get(clientMessageId: string): Promise<OutboxEntry | null>;
  /** Round 6: drop the entry of a message that disappeared (never resent). */
  delete(clientMessageId: string): Promise<void>;
}

const OUTBOX_META_COLUMNS =
  "client_message_id, local_message_id, conversation_id, peer_user_id, peer_device_id, created_at, expires_at, resend_count, last_resent_at, receipted_at, payload_kind, media_attachment_id, media_blob_cached, group_id, status";
const OUTBOX_FULL_COLUMNS =
  "client_message_id, local_message_id, conversation_id, peer_user_id, peer_device_id, plaintext, created_at, expires_at, resend_count, last_resent_at, receipted_at, payload_kind, media_attachment_id, media_blob_cached, group_id, status";

type OutboxMetaRow = {
  client_message_id: string;
  local_message_id: string;
  conversation_id: string;
  peer_user_id: string;
  peer_device_id: string;
  created_at: number;
  expires_at: number;
  resend_count: number;
  last_resent_at: number | null;
  receipted_at: number | null;
  payload_kind?: string | null;
  media_attachment_id?: string | null;
  media_blob_cached?: number | null;
  group_id?: string | null;
  status?: string | null;
};

function parseOutboxStatus(raw: string | null | undefined): OutboxStatus {
  if (raw === "waiting_for_group_key") return "waiting_for_group_key";
  if (raw === "waiting_for_peer_key") return "waiting_for_peer_key";
  return "pending";
}

function mapMetaRow(row: OutboxMetaRow): OutboxMetadata {
  const kind = row.payload_kind === "media" ? "media" : "text";
  return {
    clientMessageId: row.client_message_id,
    localMessageId: row.local_message_id,
    conversationId: row.conversation_id,
    peerUserId: row.peer_user_id,
    peerDeviceId: row.peer_device_id,
    payloadKind: kind,
    mediaAttachmentId: row.media_attachment_id ?? undefined,
    mediaBlobCached: (row.media_blob_cached ?? 0) === 1,
    groupId: row.group_id ?? undefined,
    status: parseOutboxStatus(row.status),
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    resendCount: row.resend_count,
    lastResentAt: row.last_resent_at ?? undefined,
    receiptedAt: row.receipted_at ?? undefined,
  };
}

function stripPlaintext(entry: OutboxEntry): OutboxMetadata {
  const { plaintext: _ignored, ...meta } = entry;
  return meta;
}

type OutboxRow = {
  client_message_id: string;
  local_message_id: string;
  conversation_id: string;
  peer_user_id: string;
  peer_device_id: string;
  plaintext: string;
  created_at: number;
  expires_at: number;
  resend_count: number;
  last_resent_at: number | null;
  receipted_at: number | null;
  payload_kind?: string | null;
  media_attachment_id?: string | null;
  media_blob_cached?: number | null;
  group_id?: string | null;
  status?: string | null;
};

function mapRow(row: OutboxRow): OutboxEntry {
  const kind = row.payload_kind === "media" ? "media" : "text";
  return {
    clientMessageId: row.client_message_id,
    localMessageId: row.local_message_id,
    conversationId: row.conversation_id,
    peerUserId: row.peer_user_id,
    peerDeviceId: row.peer_device_id,
    plaintext: row.plaintext,
    payloadKind: kind,
    mediaAttachmentId: row.media_attachment_id ?? undefined,
    mediaBlobCached: (row.media_blob_cached ?? 0) === 1,
    groupId: row.group_id ?? undefined,
    status: parseOutboxStatus(row.status),
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    resendCount: row.resend_count,
    lastResentAt: row.last_resent_at ?? undefined,
    receiptedAt: row.receipted_at ?? undefined,
  };
}

export class OutboxStore implements IOutboxStore {
  constructor(private readonly db: IDatabase) {}

  async upsertPending(entry: OutboxUpsertInput): Promise<void> {
    const kind = entry.payloadKind ?? "text";
    const blobCached = entry.mediaBlobCached ? 1 : 0;
    const status: OutboxStatus = entry.status ?? "pending";
    await this.db.run(
      `INSERT INTO message_outbox (
         client_message_id, local_message_id, conversation_id, peer_user_id, peer_device_id,
         plaintext, created_at, expires_at, resend_count, last_resent_at, receipted_at,
         payload_kind, media_attachment_id, media_blob_cached, group_id, status
       ) VALUES (?,?,?,?,?,?,?,?,?,?,NULL,?,?,?,?,?)
       ON CONFLICT(client_message_id) DO UPDATE SET
         plaintext = excluded.plaintext,
         expires_at = excluded.expires_at,
         local_message_id = excluded.local_message_id,
         payload_kind = excluded.payload_kind,
         media_attachment_id = excluded.media_attachment_id,
         media_blob_cached = excluded.media_blob_cached,
         group_id = excluded.group_id,
         status = excluded.status
       WHERE message_outbox.receipted_at IS NULL`,
      [
        entry.clientMessageId,
        entry.localMessageId,
        entry.conversationId,
        entry.peerUserId,
        entry.peerDeviceId,
        entry.plaintext,
        entry.createdAt,
        entry.expiresAt,
        entry.resendCount ?? 0,
        null,
        kind,
        entry.mediaAttachmentId ?? null,
        blobCached,
        entry.groupId ?? null,
        status,
      ],
    );
  }

  async markReceipted(clientMessageId: string, at: number): Promise<boolean> {
    const result = await this.db.run(
      `UPDATE message_outbox SET receipted_at = ?
       WHERE client_message_id = ? AND receipted_at IS NULL`,
      [at, clientMessageId],
    );
    return result.changes > 0;
  }

  async listPendingForPeerDevice(
    peerDeviceId: string,
    now: number,
  ): Promise<OutboxEntry[]> {
    const rows = await this.db.getAll<OutboxRow>(
      `SELECT ${OUTBOX_FULL_COLUMNS} FROM message_outbox
       WHERE peer_device_id = ? AND receipted_at IS NULL AND expires_at > ? AND status NOT IN ('waiting_for_group_key', 'waiting_for_peer_key')
       ORDER BY created_at ASC`,
      [peerDeviceId, now],
    );
    return rows.map(mapRow);
  }

  async listPendingForConversation(
    conversationId: string,
    now: number,
  ): Promise<OutboxEntry[]> {
    const rows = await this.db.getAll<OutboxRow>(
      `SELECT ${OUTBOX_FULL_COLUMNS} FROM message_outbox
       WHERE conversation_id = ? AND receipted_at IS NULL AND expires_at > ? AND status NOT IN ('waiting_for_group_key', 'waiting_for_peer_key')
       ORDER BY created_at ASC`,
      [conversationId, now],
    );
    return rows.map(mapRow);
  }

  async listPendingGroups(now: number): Promise<OutboxEntry[]> {
    const rows = await this.db.getAll<OutboxRow>(
      `SELECT ${OUTBOX_FULL_COLUMNS} FROM message_outbox
       WHERE group_id IS NOT NULL AND receipted_at IS NULL AND expires_at > ? AND status NOT IN ('waiting_for_group_key', 'waiting_for_peer_key')
       ORDER BY created_at ASC`,
      [now],
    );
    return rows.map(mapRow);
  }

  async listWaitingForGroupKey(groupId: string, now: number): Promise<OutboxEntry[]> {
    const rows = await this.db.getAll<OutboxRow>(
      `SELECT ${OUTBOX_FULL_COLUMNS} FROM message_outbox
       WHERE group_id = ? AND status = 'waiting_for_group_key' AND receipted_at IS NULL AND expires_at > ?
       ORDER BY created_at ASC, client_message_id ASC`,
      [groupId, now],
    );
    return rows.map(mapRow);
  }

  async listWaitingGroupKeyIds(now: number): Promise<string[]> {
    const rows = await this.db.getAll<{ group_id: string }>(
      `SELECT DISTINCT group_id FROM message_outbox
       WHERE group_id IS NOT NULL AND status = 'waiting_for_group_key' AND receipted_at IS NULL AND expires_at > ?`,
      [now],
    );
    return rows.map((r) => r.group_id);
  }

  async listWaitingForPeerKey(conversationId: string, now: number): Promise<OutboxEntry[]> {
    const rows = await this.db.getAll<OutboxRow>(
      `SELECT ${OUTBOX_FULL_COLUMNS} FROM message_outbox
       WHERE conversation_id = ? AND group_id IS NULL AND status = 'waiting_for_peer_key' AND receipted_at IS NULL AND expires_at > ?
       ORDER BY created_at ASC, client_message_id ASC`,
      [conversationId, now],
    );
    return rows.map(mapRow);
  }

  async listWaitingPeerKeyConversationIds(now: number): Promise<string[]> {
    const rows = await this.db.getAll<{ conversation_id: string }>(
      `SELECT DISTINCT conversation_id FROM message_outbox
       WHERE group_id IS NULL AND status = 'waiting_for_peer_key' AND receipted_at IS NULL AND expires_at > ?`,
      [now],
    );
    return rows.map((r) => r.conversation_id);
  }

  async listPendingMetadataForPeerDevice(
    peerDeviceId: string,
    now: number,
  ): Promise<OutboxMetadata[]> {
    const rows = await this.db.getAll<OutboxMetaRow>(
      `SELECT ${OUTBOX_META_COLUMNS} FROM message_outbox
       WHERE peer_device_id = ? AND receipted_at IS NULL AND expires_at > ? AND status NOT IN ('waiting_for_group_key', 'waiting_for_peer_key')
       ORDER BY created_at ASC`,
      [peerDeviceId, now],
    );
    return rows.map(mapMetaRow);
  }

  async listPendingMetadataForConversation(
    conversationId: string,
    now: number,
  ): Promise<OutboxMetadata[]> {
    const rows = await this.db.getAll<OutboxMetaRow>(
      `SELECT ${OUTBOX_META_COLUMNS} FROM message_outbox
       WHERE conversation_id = ? AND receipted_at IS NULL AND expires_at > ? AND status NOT IN ('waiting_for_group_key', 'waiting_for_peer_key')
       ORDER BY created_at ASC`,
      [conversationId, now],
    );
    return rows.map(mapMetaRow);
  }

  async listPendingGroupMetadata(now: number): Promise<OutboxMetadata[]> {
    const rows = await this.db.getAll<OutboxMetaRow>(
      `SELECT ${OUTBOX_META_COLUMNS} FROM message_outbox
       WHERE group_id IS NOT NULL AND receipted_at IS NULL AND expires_at > ? AND status NOT IN ('waiting_for_group_key', 'waiting_for_peer_key')
       ORDER BY created_at ASC`,
      [now],
    );
    return rows.map(mapMetaRow);
  }

  async incrementResend(clientMessageId: string, at: number): Promise<number> {
    await this.db.run(
      `UPDATE message_outbox
       SET resend_count = resend_count + 1, last_resent_at = ?
       WHERE client_message_id = ? AND receipted_at IS NULL`,
      [at, clientMessageId],
    );
    const row = await this.get(clientMessageId);
    return row?.resendCount ?? 0;
  }

  async updateMediaAttachment(
    clientMessageId: string,
    attachmentId: string,
    blobCached: boolean,
  ): Promise<void> {
    await this.db.run(
      `UPDATE message_outbox
       SET media_attachment_id = ?, media_blob_cached = ?
       WHERE client_message_id = ? AND receipted_at IS NULL`,
      [attachmentId, blobCached ? 1 : 0, clientMessageId],
    );
  }

  async purgeExpired(now: number): Promise<number> {
    const result = await this.db.run(
      `DELETE FROM message_outbox WHERE expires_at <= ? AND receipted_at IS NULL`,
      [now],
    );
    return result.changes;
  }

  async purgeReceipted(): Promise<number> {
    const result = await this.db.run(
      `DELETE FROM message_outbox WHERE receipted_at IS NOT NULL`,
    );
    return result.changes;
  }

  async trimConversation(
    conversationId: string,
    maxPending: number,
  ): Promise<number> {
    const rows = await this.db.getAll<{ client_message_id: string }>(
      `SELECT client_message_id FROM message_outbox
       WHERE conversation_id = ? AND receipted_at IS NULL
       ORDER BY created_at ASC`,
      [conversationId],
    );
    if (rows.length <= maxPending) return 0;
    const drop = rows.slice(0, rows.length - maxPending);
    for (const e of drop) {
      await this.db.run(
        `DELETE FROM message_outbox WHERE client_message_id = ?`,
        [e.client_message_id],
      );
    }
    return drop.length;
  }

  async delete(clientMessageId: string): Promise<void> {
    await this.db.run(`DELETE FROM message_outbox WHERE client_message_id = ?`, [clientMessageId]);
  }

  async get(clientMessageId: string): Promise<OutboxEntry | null> {
    const row = await this.db.getFirst<OutboxRow>(
      `SELECT ${OUTBOX_FULL_COLUMNS} FROM message_outbox WHERE client_message_id = ?`,
      [clientMessageId],
    );
    return row ? mapRow(row) : null;
  }
}

/** In-memory outbox for unit/E2E tests (injected clock via caller). */
export class MemoryOutboxStore implements IOutboxStore {
  private readonly rows = new Map<string, OutboxEntry>();

  async upsertPending(entry: OutboxUpsertInput): Promise<void> {
    const existing = this.rows.get(entry.clientMessageId);
    if (existing?.receiptedAt != null) return;
    this.rows.set(entry.clientMessageId, {
      ...entry,
      payloadKind: entry.payloadKind ?? "text",
      mediaBlobCached: entry.mediaBlobCached ?? false,
      mediaAttachmentId: entry.mediaAttachmentId,
      groupId: entry.groupId ?? existing?.groupId,
      status: entry.status ?? "pending",
      resendCount: entry.resendCount ?? existing?.resendCount ?? 0,
      lastResentAt: existing?.lastResentAt,
      receiptedAt: undefined,
    });
  }

  async markReceipted(clientMessageId: string, at: number): Promise<boolean> {
    const row = this.rows.get(clientMessageId);
    if (!row || row.receiptedAt != null) return false;
    this.rows.set(clientMessageId, { ...row, receiptedAt: at });
    return true;
  }

  async listPendingForPeerDevice(
    peerDeviceId: string,
    now: number,
  ): Promise<OutboxEntry[]> {
    return [...this.rows.values()]
      .filter(
        (r) =>
          r.peerDeviceId === peerDeviceId &&
          r.receiptedAt == null &&
          r.expiresAt > now &&
          r.status !== "waiting_for_group_key" &&
          r.status !== "waiting_for_peer_key",
      )
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  async listPendingForConversation(
    conversationId: string,
    now: number,
  ): Promise<OutboxEntry[]> {
    return [...this.rows.values()]
      .filter(
        (r) =>
          r.conversationId === conversationId &&
          r.receiptedAt == null &&
          r.expiresAt > now &&
          r.status !== "waiting_for_group_key" &&
          r.status !== "waiting_for_peer_key",
      )
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  async listPendingGroups(now: number): Promise<OutboxEntry[]> {
    return [...this.rows.values()]
      .filter(
        (r) =>
          r.groupId != null &&
          r.receiptedAt == null &&
          r.expiresAt > now &&
          r.status !== "waiting_for_group_key" &&
          r.status !== "waiting_for_peer_key",
      )
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  async listWaitingForGroupKey(groupId: string, now: number): Promise<OutboxEntry[]> {
    return [...this.rows.values()]
      .filter(
        (r) =>
          r.groupId === groupId &&
          r.status === "waiting_for_group_key" &&
          r.receiptedAt == null &&
          r.expiresAt > now,
      )
      .sort((a, b) => a.createdAt - b.createdAt || a.clientMessageId.localeCompare(b.clientMessageId));
  }

  async listWaitingGroupKeyIds(now: number): Promise<string[]> {
    const ids = new Set<string>();
    for (const r of this.rows.values()) {
      if (
        r.groupId != null &&
        r.status === "waiting_for_group_key" &&
        r.receiptedAt == null &&
        r.expiresAt > now
      ) {
        ids.add(r.groupId);
      }
    }
    return [...ids];
  }

  async listWaitingForPeerKey(conversationId: string, now: number): Promise<OutboxEntry[]> {
    return [...this.rows.values()]
      .filter(
        (r) =>
          r.conversationId === conversationId &&
          r.groupId == null &&
          r.status === "waiting_for_peer_key" &&
          r.receiptedAt == null &&
          r.expiresAt > now,
      )
      .sort((a, b) => a.createdAt - b.createdAt || a.clientMessageId.localeCompare(b.clientMessageId));
  }

  async listWaitingPeerKeyConversationIds(now: number): Promise<string[]> {
    const ids = new Set<string>();
    for (const r of this.rows.values()) {
      if (
        r.groupId == null &&
        r.status === "waiting_for_peer_key" &&
        r.receiptedAt == null &&
        r.expiresAt > now
      ) {
        ids.add(r.conversationId);
      }
    }
    return [...ids];
  }

  async listPendingMetadataForPeerDevice(
    peerDeviceId: string,
    now: number,
  ): Promise<OutboxMetadata[]> {
    return (await this.listPendingForPeerDevice(peerDeviceId, now)).map(stripPlaintext);
  }

  async listPendingMetadataForConversation(
    conversationId: string,
    now: number,
  ): Promise<OutboxMetadata[]> {
    return (await this.listPendingForConversation(conversationId, now)).map(stripPlaintext);
  }

  async listPendingGroupMetadata(now: number): Promise<OutboxMetadata[]> {
    return (await this.listPendingGroups(now)).map(stripPlaintext);
  }

  async incrementResend(clientMessageId: string, at: number): Promise<number> {
    const row = this.rows.get(clientMessageId);
    if (!row || row.receiptedAt != null) return 0;
    const next = { ...row, resendCount: row.resendCount + 1, lastResentAt: at };
    this.rows.set(clientMessageId, next);
    return next.resendCount;
  }

  async updateMediaAttachment(
    clientMessageId: string,
    attachmentId: string,
    blobCached: boolean,
  ): Promise<void> {
    const row = this.rows.get(clientMessageId);
    if (!row || row.receiptedAt != null) return;
    this.rows.set(clientMessageId, {
      ...row,
      mediaAttachmentId: attachmentId,
      mediaBlobCached: blobCached,
    });
  }

  async purgeExpired(now: number): Promise<number> {
    let n = 0;
    for (const [id, row] of this.rows) {
      if (row.receiptedAt == null && row.expiresAt <= now) {
        this.rows.delete(id);
        n++;
      }
    }
    return n;
  }

  async purgeReceipted(): Promise<number> {
    let n = 0;
    for (const [id, row] of this.rows) {
      if (row.receiptedAt != null) {
        this.rows.delete(id);
        n++;
      }
    }
    return n;
  }

  async trimConversation(
    conversationId: string,
    maxPending: number,
  ): Promise<number> {
    const pending = [...this.rows.values()]
      .filter(
        (r) => r.conversationId === conversationId && r.receiptedAt == null,
      )
      .sort((a, b) => a.createdAt - b.createdAt);
    if (pending.length <= maxPending) return 0;
    const drop = pending.slice(0, pending.length - maxPending);
    for (const e of drop) this.rows.delete(e.clientMessageId);
    return drop.length;
  }

  async get(clientMessageId: string): Promise<OutboxEntry | null> {
    return this.rows.get(clientMessageId) ?? null;
  }

  async delete(clientMessageId: string): Promise<void> {
    this.rows.delete(clientMessageId);
  }
}
