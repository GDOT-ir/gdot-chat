/**
 * P2-13: SQLCipher persistence for incoming two-device removal co-sign requests
 * (migration 032 `removal_cosign_requests`).
 *
 * Only requests that already passed `checkRemovalCosign` against the verified device-list chain
 * are saved here; `RemovalCosignService.approve` still re-runs `checkRemovalCosign` against the
 * live chain before co-signing.
 */
import type { IDatabase } from "@/lib/db/database-types";

import type { RemovalCosignRequest } from "./device-linking";

export type StoredRemovalCosignRequest = {
  requestId: string;
  targetDeviceId: string;
  firstDeviceId: string;
  request: RemovalCosignRequest;
  receivedAt: number;
};

export interface IRemovalCosignStore {
  save(row: StoredRemovalCosignRequest): Promise<void>;
  list(): Promise<StoredRemovalCosignRequest[]>;
  delete(requestId: string): Promise<void>;
  pruneBefore(cutoffMs: number): Promise<void>;
  clear(): Promise<void>;
}

type DbRow = {
  request_id: string;
  target_device_id: string;
  first_device_id: string;
  request_json: string;
  received_at: number;
};

function fromDbRow(r: DbRow): StoredRemovalCosignRequest | null {
  try {
    const request = JSON.parse(r.request_json) as RemovalCosignRequest;
    if (
      !request ||
      typeof request.requestId !== "string" ||
      typeof request.targetDeviceId !== "string" ||
      typeof request.firstDeviceId !== "string" ||
      typeof request.draftBodyBase64 !== "string" ||
      typeof request.firstSignatureBase64 !== "string"
    ) {
      return null;
    }
    return {
      requestId: r.request_id,
      targetDeviceId: r.target_device_id,
      firstDeviceId: r.first_device_id,
      request,
      receivedAt: r.received_at,
    };
  } catch {
    return null;
  }
}

export class RemovalCosignStore implements IRemovalCosignStore {
  constructor(private readonly db: IDatabase) {}

  async save(row: StoredRemovalCosignRequest): Promise<void> {
    await this.db.run(
      `INSERT OR REPLACE INTO removal_cosign_requests
        (request_id, target_device_id, first_device_id, request_json, received_at)
       VALUES (?, ?, ?, ?, ?)`,
      [
        row.requestId,
        row.targetDeviceId,
        row.firstDeviceId,
        JSON.stringify(row.request),
        row.receivedAt,
      ],
    );
  }

  async list(): Promise<StoredRemovalCosignRequest[]> {
    const rows = await this.db.getAll<DbRow>(
      `SELECT request_id, target_device_id, first_device_id, request_json, received_at
       FROM removal_cosign_requests
       ORDER BY received_at ASC`,
    );
    const out: StoredRemovalCosignRequest[] = [];
    for (const r of rows) {
      const parsed = fromDbRow(r);
      if (parsed) out.push(parsed);
    }
    return out;
  }

  async delete(requestId: string): Promise<void> {
    await this.db.run(`DELETE FROM removal_cosign_requests WHERE request_id = ?`, [requestId]);
  }

  async pruneBefore(cutoffMs: number): Promise<void> {
    await this.db.run(`DELETE FROM removal_cosign_requests WHERE received_at <= ?`, [cutoffMs]);
  }

  async clear(): Promise<void> {
    await this.db.run(`DELETE FROM removal_cosign_requests`);
  }
}

/** In-memory twin for unit tests and the server-E2E harness (same semantics as SQLite). */
export class MemoryRemovalCosignStore implements IRemovalCosignStore {
  private readonly rows = new Map<string, StoredRemovalCosignRequest>();

  async save(row: StoredRemovalCosignRequest): Promise<void> {
    this.rows.set(row.requestId, {
      ...row,
      request: { ...row.request },
    });
  }

  async list(): Promise<StoredRemovalCosignRequest[]> {
    return [...this.rows.values()]
      .sort((a, b) => a.receivedAt - b.receivedAt)
      .map((r) => ({ ...r, request: { ...r.request } }));
  }

  async delete(requestId: string): Promise<void> {
    this.rows.delete(requestId);
  }

  async pruneBefore(cutoffMs: number): Promise<void> {
    for (const [id, r] of this.rows) {
      if (r.receivedAt <= cutoffMs) this.rows.delete(id);
    }
  }

  async clear(): Promise<void> {
    this.rows.clear();
  }
}
