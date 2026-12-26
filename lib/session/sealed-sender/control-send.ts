/**
 * SEC-93: sealed-only delivery + durable retry queue for control payloads
 * (contact-trust sync, own-device control, removal co-sign, history transfer,
 * and group sender-key distribution).
 *
 * When sealed sender is configured, control payloads NEVER fall back to
 * identified messagesApi.send. Missing delivery keys, 401 rejections, or
 * transient sealed failures enqueue the already-encrypted ciphertext into
 * sealed_control_outbox (SQLCipher, migration 043) with exponential backoff
 * (10s -> 20s -> ... -> 5m) and flush immediately when the peer device's
 * delivery key arrives via onPeerDeliveryKeyAvailable.
 *
 * NOTE (bootstrap deadlock): two cold contacts-only peers with zero prior
 * messages or out-of-band key exchange cannot obtain each other's delivery
 * keys without a new protocol mechanism (e.g. Contact QR / invite link or
 * server-side introduction token). This module does NOT add an identified
 * fallback to bypass that boundary.
 */
import type { MessagesApi } from "@/lib/api/messages-api";
import { randomUUID } from "@/lib/crypto/random-id";
import type { IDatabase } from "@/lib/db/database-types";
import type { Clock } from "@/lib/session/inbound/constants";
import type { SealedSenderService } from "@/lib/session/sealed-sender-service";

export const CONTROL_OUTBOX_BACKOFF_BASE_MS = 10_000;
export const CONTROL_OUTBOX_BACKOFF_MAX_MS = 5 * 60 * 1000;

export type ControlOutboxKind = "contact_trust" | "group_skdm";

export type QueuedControlPayload = {
  id: string;
  kind: ControlOutboxKind;
  recipientUserId: string;
  recipientDeviceId: string;
  messageType: number;
  ciphertextBase64: string;
  attempts: number;
  nextRetryAt: number;
  createdAt: number;
};

export interface ISealedControlOutboxStore {
  enqueue(row: QueuedControlPayload): Promise<void>;
  listDue(nowMs: number, targetDeviceId?: string): Promise<QueuedControlPayload[]>;
  reschedule(id: string, attempts: number, nextRetryAt: number): Promise<void>;
  remove(id: string): Promise<void>;
}

type DbRow = {
  id: string;
  kind: string;
  recipient_user_id: string;
  recipient_device_id: string;
  message_type: number;
  ciphertext_base64: string;
  attempts: number;
  next_retry_at: number;
  created_at: number;
};

export class SqlSealedControlOutboxStore implements ISealedControlOutboxStore {
  constructor(private readonly db: IDatabase) {}

  async enqueue(row: QueuedControlPayload): Promise<void> {
    await this.db.run(
      "INSERT OR REPLACE INTO sealed_control_outbox " +
        "(id, kind, recipient_user_id, recipient_device_id, message_type, ciphertext_base64, attempts, next_retry_at, created_at) " +
        "VALUES (?,?,?,?,?,?,?,?,?)",
      [
        row.id,
        row.kind,
        row.recipientUserId,
        row.recipientDeviceId,
        row.messageType,
        row.ciphertextBase64,
        row.attempts,
        row.nextRetryAt,
        row.createdAt,
      ],
    );
  }

  async listDue(nowMs: number, targetDeviceId?: string): Promise<QueuedControlPayload[]> {
    const rows = targetDeviceId
      ? await this.db.getAll<DbRow>(
          "SELECT id, kind, recipient_user_id, recipient_device_id, message_type, ciphertext_base64, attempts, next_retry_at, created_at " +
            "FROM sealed_control_outbox WHERE recipient_device_id = ? ORDER BY created_at ASC",
          [targetDeviceId],
        )
      : await this.db.getAll<DbRow>(
          "SELECT id, kind, recipient_user_id, recipient_device_id, message_type, ciphertext_base64, attempts, next_retry_at, created_at " +
            "FROM sealed_control_outbox WHERE next_retry_at <= ? ORDER BY created_at ASC",
          [nowMs],
        );
    return rows.map((r) => ({
      id: r.id,
      kind: r.kind === "group_skdm" ? "group_skdm" : "contact_trust",
      recipientUserId: r.recipient_user_id,
      recipientDeviceId: r.recipient_device_id,
      messageType: r.message_type,
      ciphertextBase64: r.ciphertext_base64,
      attempts: r.attempts,
      nextRetryAt: r.next_retry_at,
      createdAt: r.created_at,
    }));
  }

  async reschedule(id: string, attempts: number, nextRetryAt: number): Promise<void> {
    await this.db.run(
      "UPDATE sealed_control_outbox SET attempts = ?, next_retry_at = ? WHERE id = ?",
      [attempts, nextRetryAt, id],
    );
  }

  async remove(id: string): Promise<void> {
    await this.db.run("DELETE FROM sealed_control_outbox WHERE id = ?", [id]);
  }
}

export class MemorySealedControlOutboxStore implements ISealedControlOutboxStore {
  readonly rows = new Map<string, QueuedControlPayload>();

  async enqueue(row: QueuedControlPayload): Promise<void> {
    this.rows.set(row.id, { ...row });
  }

  async listDue(nowMs: number, targetDeviceId?: string): Promise<QueuedControlPayload[]> {
    return [...this.rows.values()]
      .filter((r) =>
        targetDeviceId
          ? r.recipientDeviceId === targetDeviceId
          : r.nextRetryAt <= nowMs,
      )
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((r) => ({ ...r }));
  }

  async reschedule(id: string, attempts: number, nextRetryAt: number): Promise<void> {
    const r = this.rows.get(id);
    if (r) this.rows.set(id, { ...r, attempts, nextRetryAt });
  }

  async remove(id: string): Promise<void> {
    this.rows.delete(id);
  }
}

export function nextControlRetryDelayMs(attempts: number): number {
  const exp = Math.max(0, attempts - 1);
  return Math.min(CONTROL_OUTBOX_BACKOFF_BASE_MS * 2 ** exp, CONTROL_OUTBOX_BACKOFF_MAX_MS);
}

export class SealedControlSender {
  private sealedSender: SealedSenderService | null = null;
  private flushInFlight: Promise<{ flushed: number; waiting: number }> | null = null;

  constructor(
    private readonly deps: {
      messagesApi: Pick<MessagesApi, "send">;
      store: ISealedControlOutboxStore;
      clock?: Clock;
    },
  ) {}

  private get clock(): Clock {
    return this.deps.clock ?? (() => Date.now());
  }

  setSealedSender(svc: SealedSenderService | null): void {
    this.sealedSender = svc;
  }

  async send(args: {
    kind: ControlOutboxKind;
    recipientUserId: string;
    recipientDeviceId: string;
    messageType: number;
    ciphertextBase64: string;
  }): Promise<{ queued: boolean; envelopeId: string | null }> {
    const sealed = this.sealedSender;
    if (sealed?.isConfigured()) {
      try {
        const res = await sealed.sendSealedMessageOrThrow({
          recipientUserId: args.recipientUserId,
          recipientDeviceId: args.recipientDeviceId,
          messageType: args.messageType,
          ciphertextBase64: args.ciphertextBase64,
        });
        if (res?.envelopeId) {
          return { queued: false, envelopeId: res.envelopeId };
        }
      } catch {
        // Never downgrade to identified delivery when sealed sender is configured.
      }
      const now = this.clock();
      await this.deps.store.enqueue({
        id: randomUUID(),
        kind: args.kind,
        recipientUserId: args.recipientUserId,
        recipientDeviceId: args.recipientDeviceId,
        messageType: args.messageType,
        ciphertextBase64: args.ciphertextBase64,
        attempts: 1,
        nextRetryAt: now + nextControlRetryDelayMs(1),
        createdAt: now,
      });
      return { queued: true, envelopeId: null };
    }
    // sealed-fallback-allow: user-chosen-identified
    const res = await this.deps.messagesApi.send({
      recipientUserId: args.recipientUserId,
      recipientDeviceId: args.recipientDeviceId,
      messageType: args.messageType,
      ciphertextBase64: args.ciphertextBase64,
    });
    return { queued: false, envelopeId: res.envelopeId };
  }

  async flush(targetDeviceId?: string): Promise<{ flushed: number; waiting: number }> {
    if (this.flushInFlight) return this.flushInFlight;
    const run = (async () => {
      const sealed = this.sealedSender;
      if (!sealed?.isConfigured()) return { flushed: 0, waiting: 0 };
      const now = this.clock();
      const due = await this.deps.store.listDue(now, targetDeviceId);
      let flushed = 0;
      let waiting = 0;
      for (const row of due) {
        try {
          const res = await sealed.sendSealedMessageOrThrow({
            recipientUserId: row.recipientUserId,
            recipientDeviceId: row.recipientDeviceId,
            messageType: row.messageType,
            ciphertextBase64: row.ciphertextBase64,
          });
          if (res?.envelopeId) {
            await this.deps.store.remove(row.id);
            flushed++;
            continue;
          }
        } catch {
          // Stay queued with exponential backoff; never fall back to identified send.
        }
        const attempts = row.attempts + 1;
        await this.deps.store.reschedule(row.id, attempts, now + nextControlRetryDelayMs(attempts));
        waiting++;
      }
      return { flushed, waiting };
    })();
    this.flushInFlight = run;
    try {
      return await run;
    } finally {
      this.flushInFlight = null;
    }
  }
}
