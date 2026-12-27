/**
 * SEC-93 / PERF-46: sealed-only delivery + durable, bounded retry queue for control
 * payloads (contact-trust sync, own-device control, removal co-sign, history transfer,
 * and group sender-key distribution).
 *
 * When sealed sender is configured, control payloads NEVER fall back to
 * identified messagesApi.send. Missing delivery keys, 401 rejections, or
 * transient sealed failures enqueue the already-encrypted ciphertext into
 * sealed_control_outbox (SQLCipher, migration 043) with exponential backoff
 * (10s -> 20s -> ... -> 5m), bounded by TTL (7 days), max attempts (20), and
 * max rows (500), purged immediately on device revocation, and flushed
 * immediately when the peer device's delivery key arrives via
 * onPeerDeliveryKeyAvailable.
 */
import type { MessagesApi } from "@/lib/api/messages-api";
import { randomUUID } from "@/lib/crypto/random-id";
import type { IDatabase } from "@/lib/db/database-types";
import type { Clock } from "@/lib/session/inbound/constants";
import type { SealedSenderService } from "@/lib/session/sealed-sender-service";

export const CONTROL_OUTBOX_BACKOFF_BASE_MS = 10_000;
export const CONTROL_OUTBOX_BACKOFF_MAX_MS = 5 * 60 * 1000;
export const CONTROL_OUTBOX_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const CONTROL_OUTBOX_MAX_ATTEMPTS = 20;
export const CONTROL_OUTBOX_MAX_ROWS = 500;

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
  purgeForDevice(deviceId: string): Promise<number>;
  prune(nowMs: number, maxRows?: number): Promise<number>;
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
    const minCreatedAt = nowMs - CONTROL_OUTBOX_TTL_MS;
    const rows = targetDeviceId
      ? await this.db.getAll<DbRow>(
          "SELECT id, kind, recipient_user_id, recipient_device_id, message_type, ciphertext_base64, attempts, next_retry_at, created_at " +
            "FROM sealed_control_outbox " +
            "WHERE recipient_device_id = ? AND created_at > ? AND attempts < ? " +
            "ORDER BY created_at ASC",
          [targetDeviceId, minCreatedAt, CONTROL_OUTBOX_MAX_ATTEMPTS],
        )
      : await this.db.getAll<DbRow>(
          "SELECT id, kind, recipient_user_id, recipient_device_id, message_type, ciphertext_base64, attempts, next_retry_at, created_at " +
            "FROM sealed_control_outbox " +
            "WHERE next_retry_at <= ? AND created_at > ? AND attempts < ? " +
            "ORDER BY created_at ASC",
          [nowMs, minCreatedAt, CONTROL_OUTBOX_MAX_ATTEMPTS],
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

  async purgeForDevice(deviceId: string): Promise<number> {
    const res = await this.db.run(
      "DELETE FROM sealed_control_outbox WHERE recipient_device_id = ?",
      [deviceId],
    );
    return res.changes ?? 0;
  }

  async prune(nowMs: number, maxRows: number = CONTROL_OUTBOX_MAX_ROWS): Promise<number> {
    const minCreatedAt = nowMs - CONTROL_OUTBOX_TTL_MS;
    let removed = 0;
    const expired = await this.db.run(
      "DELETE FROM sealed_control_outbox WHERE created_at <= ? OR attempts >= ?",
      [minCreatedAt, CONTROL_OUTBOX_MAX_ATTEMPTS],
    );
    removed += expired.changes ?? 0;

    const cap = Math.max(0, Math.floor(maxRows));
    const countRow = await this.db.getFirst<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM sealed_control_outbox",
    );
    const total = countRow?.cnt ?? 0;
    if (total > cap) {
      const excess = total - cap;
      const trimmed = await this.db.run(
        "DELETE FROM sealed_control_outbox WHERE id IN (" +
          "SELECT id FROM sealed_control_outbox ORDER BY created_at ASC, id ASC LIMIT ?" +
          ")",
        [excess],
      );
      removed += trimmed.changes ?? 0;
    }
    return removed;
  }
}

export class MemorySealedControlOutboxStore implements ISealedControlOutboxStore {
  readonly rows = new Map<string, QueuedControlPayload>();

  async enqueue(row: QueuedControlPayload): Promise<void> {
    this.rows.set(row.id, { ...row });
  }

  async listDue(nowMs: number, targetDeviceId?: string): Promise<QueuedControlPayload[]> {
    const minCreatedAt = nowMs - CONTROL_OUTBOX_TTL_MS;
    return [...this.rows.values()]
      .filter((r) => {
        if (r.createdAt <= minCreatedAt || r.attempts >= CONTROL_OUTBOX_MAX_ATTEMPTS) return false;
        return targetDeviceId
          ? r.recipientDeviceId === targetDeviceId
          : r.nextRetryAt <= nowMs;
      })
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

  async purgeForDevice(deviceId: string): Promise<number> {
    let removed = 0;
    for (const [id, r] of this.rows) {
      if (r.recipientDeviceId === deviceId) {
        this.rows.delete(id);
        removed++;
      }
    }
    return removed;
  }

  async prune(nowMs: number, maxRows: number = CONTROL_OUTBOX_MAX_ROWS): Promise<number> {
    const minCreatedAt = nowMs - CONTROL_OUTBOX_TTL_MS;
    let removed = 0;
    for (const [id, r] of this.rows) {
      if (r.createdAt <= minCreatedAt || r.attempts >= CONTROL_OUTBOX_MAX_ATTEMPTS) {
        this.rows.delete(id);
        removed++;
      }
    }
    const cap = Math.max(0, Math.floor(maxRows));
    if (this.rows.size > cap) {
      const oldest = [...this.rows.values()].sort(
        (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id),
      );
      const excess = this.rows.size - cap;
      for (let i = 0; i < excess; i++) {
        this.rows.delete(oldest[i]!.id);
        removed++;
      }
    }
    return removed;
  }
}

export function nextControlRetryDelayMs(attempts: number): number {
  const exp = Math.max(0, attempts - 1);
  return Math.min(CONTROL_OUTBOX_BACKOFF_BASE_MS * 2 ** exp, CONTROL_OUTBOX_BACKOFF_MAX_MS);
}

export class SealedControlSender {
  private sealedSender: SealedSenderService | null = null;
  private flushInFlight: Promise<{ flushed: number; waiting: number }> | null = null;
  private pendingFlushAll = false;
  private readonly pendingFlushDevices = new Set<string>();

  constructor(
    private readonly deps: {
      messagesApi: Pick<MessagesApi, "send">;
      store: ISealedControlOutboxStore;
      clock?: Clock;
      maxRows?: number;
    },
  ) {}

  private get clock(): Clock {
    return this.deps.clock ?? (() => Date.now());
  }

  private get maxRows(): number {
    return this.deps.maxRows ?? CONTROL_OUTBOX_MAX_ROWS;
  }

  setSealedSender(svc: SealedSenderService | null): void {
    this.sealedSender = svc;
  }

  purgeForDevice(deviceId: string): Promise<number> {
    return this.deps.store.purgeForDevice(deviceId);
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
      await this.deps.store.prune(now, this.maxRows);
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
    if (this.flushInFlight) {
      if (targetDeviceId) {
        this.pendingFlushDevices.add(targetDeviceId);
      } else {
        this.pendingFlushAll = true;
      }
      return this.flushInFlight;
    }

    const flushPass = async (deviceId?: string): Promise<{ flushed: number; waiting: number }> => {
      const sealed = this.sealedSender;
      if (!sealed?.isConfigured()) return { flushed: 0, waiting: 0 };
      const now = this.clock();
      await this.deps.store.prune(now, this.maxRows);
      const due = await this.deps.store.listDue(now, deviceId);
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
        if (attempts >= CONTROL_OUTBOX_MAX_ATTEMPTS) {
          await this.deps.store.remove(row.id);
        } else {
          await this.deps.store.reschedule(
            row.id,
            attempts,
            now + nextControlRetryDelayMs(attempts),
          );
          waiting++;
        }
      }
      return { flushed, waiting };
    };

    const run = (async () => {
      let totalFlushed = 0;
      let lastWaiting = 0;
      let nextTargets: (string | undefined)[] = [targetDeviceId];

      while (nextTargets.length > 0) {
        for (const dev of nextTargets) {
          const res = await flushPass(dev);
          totalFlushed += res.flushed;
          lastWaiting = res.waiting;
        }
        if (this.pendingFlushAll) {
          this.pendingFlushAll = false;
          this.pendingFlushDevices.clear();
          nextTargets = [undefined];
        } else if (this.pendingFlushDevices.size > 0) {
          nextTargets = [...this.pendingFlushDevices];
          this.pendingFlushDevices.clear();
        } else {
          nextTargets = [];
        }
      }

      return { flushed: totalFlushed, waiting: lastWaiting };
    })();

    this.flushInFlight = run;
    try {
      return await run;
    } finally {
      if (this.flushInFlight === run) {
        this.flushInFlight = null;
      }
    }
  }
}
