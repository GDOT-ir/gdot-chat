/**
 * This phone's place in its account (migration 015 `own_identity`): the account's MIK and USK
 * public keys, the USK private key wrapped by the device-bound hardware key, and this device's
 * DSK (alias + public key + hardware level). The MIK private key is never stored.
 */
import type { IDatabase } from "@/lib/db/database-types";

import type { HwLevel } from "./types";

export type OwnIdentity = {
  userId: string;
  deviceId: string;
  /** The account id inside the signed device list. */
  accountId: string;
  mikPublic: Uint8Array;
  uskPublic: Uint8Array;
  /** USK Ed25519 seed sealed with HardwareKeys.wrap(IDENTITY_WRAP_ALIAS, …, USK_PRIVATE_AAD). */
  uskPrivateWrapped: Uint8Array;
  dskAlias: string;
  dskPublic: Uint8Array;
  hwLevel: HwLevel;
  createdAt: number;
};

export interface IOwnIdentityStore {
  save(identity: OwnIdentity): Promise<void>;
  get(): Promise<OwnIdentity | null>;
  clear(): Promise<void>;
}

type Row = {
  user_id: string;
  device_id: string;
  account_id: string;
  mik_public: Uint8Array;
  usk_public: Uint8Array;
  usk_private_wrapped: Uint8Array;
  dsk_alias: string;
  dsk_public: Uint8Array;
  hw_level: string;
  created_at: number;
};

export class OwnIdentityStore implements IOwnIdentityStore {
  constructor(private readonly db: IDatabase) {}

  async save(i: OwnIdentity): Promise<void> {
    // One row per phone: a new identity replaces any previous one.
    await this.db.run(`DELETE FROM own_identity`);
    await this.db.run(
      `INSERT INTO own_identity (user_id, device_id, account_id, mik_public, usk_public, usk_private_wrapped,
         dsk_alias, dsk_public, hw_level, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [i.userId, i.deviceId, i.accountId, i.mikPublic, i.uskPublic, i.uskPrivateWrapped, i.dskAlias, i.dskPublic, i.hwLevel, i.createdAt],
    );
  }

  async get(): Promise<OwnIdentity | null> {
    const r = await this.db.getFirst<Row>(
      `SELECT user_id, device_id, account_id, mik_public, usk_public, usk_private_wrapped, dsk_alias, dsk_public,
         hw_level, created_at FROM own_identity LIMIT 1`,
    );
    if (!r) return null;
    return {
      userId: r.user_id,
      deviceId: r.device_id,
      accountId: r.account_id,
      mikPublic: new Uint8Array(r.mik_public),
      uskPublic: new Uint8Array(r.usk_public),
      uskPrivateWrapped: new Uint8Array(r.usk_private_wrapped),
      dskAlias: r.dsk_alias,
      dskPublic: new Uint8Array(r.dsk_public),
      hwLevel: r.hw_level as HwLevel,
      createdAt: r.created_at,
    };
  }

  async clear(): Promise<void> {
    await this.db.run(`DELETE FROM own_identity`);
  }
}

/** In-memory twin (a Map, so test "is this store empty" checks see its contents). */
export class MemoryOwnIdentityStore implements IOwnIdentityStore {
  private readonly rows = new Map<"self", OwnIdentity>();
  async save(i: OwnIdentity): Promise<void> {
    this.rows.set("self", { ...i });
  }
  async get(): Promise<OwnIdentity | null> {
    const v = this.rows.get("self");
    return v ? { ...v } : null;
  }
  async clear(): Promise<void> {
    this.rows.clear();
  }
}
