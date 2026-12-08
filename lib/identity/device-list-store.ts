/**
 * Persistence for verified signed device lists (migration 015 `device_lists`). Only lists that
 * passed validation are stored; the stored bytes are the exact signed body so the chain can be
 * re-verified at any time.
 */
import type { IDatabase } from "@/lib/db/database-types";

import { decodeDeviceList } from "./codec";
import { listHash } from "./hash";
import type { ListSigner, SignedDeviceList } from "./types";

export type StoredDeviceList = { signed: SignedDeviceList; listHash: Uint8Array; verifiedAt: number };

export interface IDeviceListStore {
  save(userId: string, signed: SignedDeviceList, verifiedAt: number): Promise<void>;
  latest(userId: string): Promise<StoredDeviceList | null>;
  /** Every stored version for the account, oldest first. */
  chain(userId: string): Promise<StoredDeviceList[]>;
  clear(userId: string): Promise<void>;
}

const SIG_LEN = 64;

function joinSigs(sigs: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(sigs.length * SIG_LEN);
  sigs.forEach((s, i) => {
    if (s.length !== SIG_LEN) throw new Error(`signature ${i} is ${s.length} bytes`);
    out.set(s, i * SIG_LEN);
  });
  return out;
}

function splitSigs(b: Uint8Array): Uint8Array[] {
  if (b.length % SIG_LEN !== 0) throw new Error("stored signatures are corrupt");
  const out: Uint8Array[] = [];
  for (let i = 0; i < b.length; i += SIG_LEN) out.push(b.slice(i, i + SIG_LEN));
  return out;
}

type Row = {
  version: number;
  list_hash: Uint8Array;
  body: Uint8Array;
  signer_json: string;
  sigs: Uint8Array;
  verified_at: number;
};

function fromRow(r: Row): StoredDeviceList {
  const body = new Uint8Array(r.body);
  const signer = JSON.parse(r.signer_json) as ListSigner;
  return {
    signed: { body, list: decodeDeviceList(body), signer, sigs: splitSigs(new Uint8Array(r.sigs)) },
    listHash: new Uint8Array(r.list_hash),
    verifiedAt: r.verified_at,
  };
}

export class DeviceListStore implements IDeviceListStore {
  constructor(private readonly db: IDatabase) {}

  async save(userId: string, signed: SignedDeviceList, verifiedAt: number): Promise<void> {
    await this.db.run(
      `INSERT OR REPLACE INTO device_lists (user_id, version, list_hash, body, signer_kind, signer_json, sigs, verified_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        userId,
        signed.list.version,
        listHash(signed.body),
        signed.body,
        signed.signer.kind,
        JSON.stringify(signed.signer),
        joinSigs(signed.sigs),
        verifiedAt,
      ],
    );
  }

  async latest(userId: string): Promise<StoredDeviceList | null> {
    const r = await this.db.getFirst<Row>(
      `SELECT version, list_hash, body, signer_json, sigs, verified_at FROM device_lists
       WHERE user_id = ? ORDER BY version DESC LIMIT 1`,
      [userId],
    );
    return r ? fromRow(r) : null;
  }

  async chain(userId: string): Promise<StoredDeviceList[]> {
    const rows = await this.db.getAll<Row>(
      `SELECT version, list_hash, body, signer_json, sigs, verified_at FROM device_lists
       WHERE user_id = ? ORDER BY version ASC`,
      [userId],
    );
    return rows.map(fromRow);
  }

  async clear(userId: string): Promise<void> {
    await this.db.run(`DELETE FROM device_lists WHERE user_id = ?`, [userId]);
  }
}

/** In-memory twin for tests and the server-E2E harness (same semantics as the SQL store). */
export class MemoryDeviceListStore implements IDeviceListStore {
  private readonly rows = new Map<string, Map<number, StoredDeviceList>>();

  async save(userId: string, signed: SignedDeviceList, verifiedAt: number): Promise<void> {
    const m = this.rows.get(userId) ?? new Map<number, StoredDeviceList>();
    m.set(signed.list.version, {
      signed: { ...signed, body: signed.body.slice(), sigs: signed.sigs.map((s) => s.slice()) },
      listHash: listHash(signed.body),
      verifiedAt,
    });
    this.rows.set(userId, m);
  }

  async latest(userId: string): Promise<StoredDeviceList | null> {
    const c = await this.chain(userId);
    return c[c.length - 1] ?? null;
  }

  async chain(userId: string): Promise<StoredDeviceList[]> {
    return [...(this.rows.get(userId)?.values() ?? [])].sort((a, b) => a.signed.list.version - b.signed.list.version);
  }

  async clear(userId: string): Promise<void> {
    this.rows.delete(userId);
  }
}
