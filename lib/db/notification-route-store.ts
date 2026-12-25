/**
 * FEAT-26: SQLCipher store for opaque, single-use local notification route tokens.
 *
 * Privacy contract:
 *  - Tokens are 128-bit cryptographically random values encoded as base64url (22 chars).
 *  - Notifications carry ONLY the token; target IDs stay strictly inside SQLCipher.
 *  - Consuming a token reads and deletes it atomically (single-use).
 *  - Expired tokens (default TTL: 7 days) are rejected on consume and pruned via indexed delete.
 *  - All rows are wiped on sign-out / account switch (destructiveSignOut) and duress wipe.
 */
import { bytesToBase64Url } from "@/lib/crypto/encoding";
import type { IDatabase } from "@/lib/db/database-types";

export const NOTIFICATION_ROUTE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const NOTIFICATION_TOKEN_BYTES = 16;
export const NOTIFICATION_TOKEN_REGEX = /^[A-Za-z0-9_-]{16,64}$/;

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type NotificationRouteTarget =
  | { kind: "conversation"; id: string }
  | { kind: "group"; id: string }
  | { kind: "devices" }
  | { kind: "link-approve" }
  | { kind: "message-requests" }
  | { kind: "chats" };

export interface INotificationRouteStore {
  create(
    target: NotificationRouteTarget,
    opts?: { ttlMs?: number; now?: number },
  ): Promise<string>;
  consume(token: string, now?: number): Promise<NotificationRouteTarget | null>;
  purgeExpired(now?: number): Promise<number>;
  clear(): Promise<void>;
}

export function isValidNotificationToken(value: unknown): value is string {
  return typeof value === "string" && NOTIFICATION_TOKEN_REGEX.test(value);
}

export function isValidRouteUuid(value: unknown): value is string {
  return typeof value === "string" && value.length <= 36 && UUID_REGEX.test(value);
}

export function generateNotificationToken(
  randomBytesFn?: (length: number) => Uint8Array,
): string {
  let bytes: Uint8Array;
  if (randomBytesFn) {
    bytes = randomBytesFn(NOTIFICATION_TOKEN_BYTES);
  } else {
    const fresh = new Uint8Array(new ArrayBuffer(NOTIFICATION_TOKEN_BYTES));
    globalThis.crypto.getRandomValues(fresh);
    bytes = fresh;
  }
  if (bytes.length !== NOTIFICATION_TOKEN_BYTES) {
    throw new Error("Notification token randomness must be 128 bits");
  }
  return bytesToBase64Url(bytes);
}

/** Validates and strips any unexpected properties from a notification route target. */
export function normalizeNotificationRouteTarget(
  raw: unknown,
): NotificationRouteTarget | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  switch (obj.kind) {
    case "conversation":
      return isValidRouteUuid(obj.id)
        ? { kind: "conversation", id: obj.id.toLowerCase() }
        : null;
    case "group":
      return isValidRouteUuid(obj.id)
        ? { kind: "group", id: obj.id.toLowerCase() }
        : null;
    case "devices":
      return { kind: "devices" };
    case "link-approve":
      return { kind: "link-approve" };
    case "message-requests":
      return { kind: "message-requests" };
    case "chats":
      return { kind: "chats" };
    default:
      return null;
  }
}

type DbRow = {
  route_json: string;
  expires_at: number;
};

function parseRouteJson(json: string): NotificationRouteTarget | null {
  try {
    return normalizeNotificationRouteTarget(JSON.parse(json));
  } catch {
    return null;
  }
}

export class NotificationRouteStore implements INotificationRouteStore {
  constructor(
    private readonly db: IDatabase,
    private readonly randomBytesFn?: (length: number) => Uint8Array,
  ) {}

  async create(
    target: NotificationRouteTarget,
    opts?: { ttlMs?: number; now?: number },
  ): Promise<string> {
    if (!this.db.isOpen()) {
      throw new Error("Database is locked or closed");
    }
    const normalized = normalizeNotificationRouteTarget(target);
    if (!normalized) {
      throw new Error("Invalid notification route target");
    }
    const now = opts?.now ?? Date.now();
    const ttlMs = opts?.ttlMs ?? NOTIFICATION_ROUTE_TTL_MS;
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new Error("Notification route TTL must be positive");
    }
    const token = generateNotificationToken(this.randomBytesFn);
    await this.db.run(
      `INSERT INTO notification_route_tokens (token, route_json, created_at, expires_at)
       VALUES (?, ?, ?, ?)`,
      [token, JSON.stringify(normalized), now, now + ttlMs],
    );
    return token;
  }

  async consume(
    token: string,
    now = Date.now(),
  ): Promise<NotificationRouteTarget | null> {
    if (!isValidNotificationToken(token) || !this.db.isOpen()) {
      return null;
    }
    let result: NotificationRouteTarget | null = null;
    await this.db.withTransaction(async () => {
      const row = await this.db.getFirst<DbRow>(
        `SELECT route_json, expires_at
         FROM notification_route_tokens
         WHERE token = ?`,
        [token],
      );
      if (!row) return;
      await this.db.run(
        `DELETE FROM notification_route_tokens WHERE token = ?`,
        [token],
      );
      if (row.expires_at <= now) return;
      result = parseRouteJson(row.route_json);
    });
    return result;
  }

  async purgeExpired(now = Date.now()): Promise<number> {
    if (!this.db.isOpen()) return 0;
    const before = await this.db.getFirst<{ count: number }>(
      `SELECT COUNT(*) AS count FROM notification_route_tokens WHERE expires_at <= ?`,
      [now],
    );
    await this.db.run(
      `DELETE FROM notification_route_tokens WHERE expires_at <= ?`,
      [now],
    );
    return before?.count ?? 0;
  }

  async clear(): Promise<void> {
    if (!this.db.isOpen()) return;
    await this.db.run(`DELETE FROM notification_route_tokens`);
  }
}

/** In-memory twin for unit and UI tests (same single-use, TTL, and purge semantics). */
export class MemoryNotificationRouteStore implements INotificationRouteStore {
  private readonly rows = new Map<string, { target: NotificationRouteTarget; expiresAt: number }>();

  constructor(private readonly randomBytesFn?: (length: number) => Uint8Array) {}

  async create(
    target: NotificationRouteTarget,
    opts?: { ttlMs?: number; now?: number },
  ): Promise<string> {
    const normalized = normalizeNotificationRouteTarget(target);
    if (!normalized) {
      throw new Error("Invalid notification route target");
    }
    const now = opts?.now ?? Date.now();
    const ttlMs = opts?.ttlMs ?? NOTIFICATION_ROUTE_TTL_MS;
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new Error("Notification route TTL must be positive");
    }
    const token = generateNotificationToken(this.randomBytesFn);
    this.rows.set(token, { target: { ...normalized }, expiresAt: now + ttlMs });
    return token;
  }

  async consume(
    token: string,
    now = Date.now(),
  ): Promise<NotificationRouteTarget | null> {
    if (!isValidNotificationToken(token)) return null;
    const row = this.rows.get(token);
    if (!row) return null;
    this.rows.delete(token);
    if (row.expiresAt <= now) return null;
    return { ...row.target };
  }

  async purgeExpired(now = Date.now()): Promise<number> {
    let removed = 0;
    for (const [token, row] of this.rows) {
      if (row.expiresAt <= now) {
        this.rows.delete(token);
        removed += 1;
      }
    }
    return removed;
  }

  async clear(): Promise<void> {
    this.rows.clear();
  }

  size(): number {
    return this.rows.size;
  }
}
