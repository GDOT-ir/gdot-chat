/**
 * Per-contact trust (migrations 015 + 016 `contact_trust`):
 *  - mikPublic: the contact's master identity key, pinned the first time we saw a verified chain
 *    (trust on first use). Everything else (devices, safety number) hangs off it.
 *  - ackVersion: the newest device-list version the user has acknowledged. In strict mode only
 *    devices added up to it receive messages.
 *  - crossSig / crossSignedAt: our USK signature over (us, them, their MIK) — "verified".
 *  - strict: per-contact strict mode (default off).
 *  - mikChangedTo: the server switched this contact to another MIK; sending is blocked until the
 *    user accepts it (re-pin) after checking the new safety number.
 */
import type { IDatabase } from "@/lib/db/database-types";

export type ContactTrust = {
  userId: string;
  mikPublic: Uint8Array;
  pinnedAt: number;
  ackVersion: number;
  crossSig: Uint8Array | null;
  crossSignedAt: number | null;
  strict: boolean;
  mikChangedTo: Uint8Array | null;
  /** The legacy per-device "verified" flag was looked at (migrated or not) once. */
  legacyChecked: boolean;
};

export interface IContactTrustStore {
  get(userId: string): Promise<ContactTrust | null>;
  save(trust: ContactTrust): Promise<void>;
  list(): Promise<ContactTrust[]>;
  delete(userId: string): Promise<void>;
}

type Row = {
  user_id: string;
  mik_public: Uint8Array;
  pinned_at: number;
  cross_signed_sig: Uint8Array | null;
  strict: number;
  ack_version: number;
  cross_signed_at: number | null;
  mik_changed_to: Uint8Array | null;
  legacy_checked: number;
};

const COLS = `user_id, mik_public, pinned_at, cross_signed_sig, strict, ack_version, cross_signed_at, mik_changed_to, legacy_checked`;

function fromRow(r: Row): ContactTrust {
  return {
    userId: r.user_id,
    mikPublic: new Uint8Array(r.mik_public),
    pinnedAt: r.pinned_at,
    ackVersion: r.ack_version,
    crossSig: r.cross_signed_sig ? new Uint8Array(r.cross_signed_sig) : null,
    crossSignedAt: r.cross_signed_at,
    strict: r.strict === 1,
    mikChangedTo: r.mik_changed_to ? new Uint8Array(r.mik_changed_to) : null,
    legacyChecked: r.legacy_checked === 1,
  };
}

function copy(t: ContactTrust): ContactTrust {
  return {
    ...t,
    mikPublic: t.mikPublic.slice(),
    crossSig: t.crossSig ? t.crossSig.slice() : null,
    mikChangedTo: t.mikChangedTo ? t.mikChangedTo.slice() : null,
  };
}

export class ContactTrustStore implements IContactTrustStore {
  constructor(private readonly db: IDatabase) {}

  async get(userId: string): Promise<ContactTrust | null> {
    const r = await this.db.getFirst<Row>(`SELECT ${COLS} FROM contact_trust WHERE user_id = ?`, [userId]);
    return r ? fromRow(r) : null;
  }

  async save(t: ContactTrust): Promise<void> {
    await this.db.run(
      `INSERT OR REPLACE INTO contact_trust (${COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        t.userId,
        t.mikPublic,
        t.pinnedAt,
        t.crossSig,
        t.strict ? 1 : 0,
        t.ackVersion,
        t.crossSignedAt,
        t.mikChangedTo,
        t.legacyChecked ? 1 : 0,
      ],
    );
  }

  async list(): Promise<ContactTrust[]> {
    return (await this.db.getAll<Row>(`SELECT ${COLS} FROM contact_trust ORDER BY user_id`)).map(fromRow);
  }

  async delete(userId: string): Promise<void> {
    await this.db.run(`DELETE FROM contact_trust WHERE user_id = ?`, [userId]);
  }
}

export class MemoryContactTrustStore implements IContactTrustStore {
  private readonly rows = new Map<string, ContactTrust>();
  async get(userId: string): Promise<ContactTrust | null> {
    const r = this.rows.get(userId);
    return r ? copy(r) : null;
  }
  async save(t: ContactTrust): Promise<void> {
    this.rows.set(t.userId, copy(t));
  }
  async list(): Promise<ContactTrust[]> {
    return [...this.rows.values()].sort((a, b) => a.userId.localeCompare(b.userId)).map(copy);
  }
  async delete(userId: string): Promise<void> {
    this.rows.delete(userId);
  }
}
