import type { PreKey, SignedPreKey } from "@/lib/crypto/types";

import type { IDatabase } from "./database-types";

export interface StoredKyberPreKey {
  keyId: number;
  isLastResort: boolean;
  record: Uint8Array;
  publicKey: Uint8Array;
  signature: Uint8Array;
  used?: boolean;
}

export interface ICryptoKeyStore {
  getIdentityPrivateKey(): Promise<Uint8Array | null>;
  saveIdentityPrivateKey(privateKey: Uint8Array): Promise<void>;
  getSignedPreKey(keyId: number): Promise<SignedPreKey | null>;
  saveSignedPreKey(key: SignedPreKey): Promise<void>;
  getOneTimePreKey(keyId: number): Promise<PreKey | null>;
  saveOneTimePreKeys(keys: PreKey[]): Promise<void>;
  /** Mark OTK consumed and clear private key material so it cannot be loaded again. */
  removeOneTimePreKey(keyId: number): Promise<void>;
  getNextOtkKeyId(): Promise<number>;
  setNextOtkKeyId(nextId: number): Promise<void>;
  /** Next signed-pre-key id (max existing signed key_id + 1, or 1). */
  getNextSignedPreKeyId(): Promise<number>;
  /** Round 7: Kyber-1024 PQXDH prekeys (last-resort + one-time). */
  getKyberPreKey?(keyId: number): Promise<StoredKyberPreKey | null>;
  saveKyberPreKey?(key: StoredKyberPreKey): Promise<void>;
  saveKyberPreKeys?(keys: StoredKyberPreKey[]): Promise<void>;
  markKyberPreKeyUsed?(keyId: number): Promise<void>;
  hasLastResortKyberPreKey?(): Promise<boolean>;
  getNextKyberPreKeyId?(): Promise<number>;
  setNextKyberPreKeyId?(nextId: number): Promise<void>;
  listOneTimePreKeys?(): Promise<PreKey[]>;
  listSignedPreKeys?(): Promise<SignedPreKey[]>;
  listKyberPreKeys?(): Promise<StoredKyberPreKey[]>;
}

/** saveIdentityPrivateKey stored nothing (no local_identity row yet). */
export class IdentityKeyNotSavedError extends Error {
  readonly code = "IDENTITY_KEY_NOT_SAVED" as const;

  constructor(readonly changes: number) {
    super(`Identity private key was not saved (rows changed: ${changes}); save the local identity first.`);
    this.name = "IdentityKeyNotSavedError";
  }
}

const PREKEY_COLUMNS = "key_id, key_type, public_key, private_key, signature";

type PreKeyRow = {
  key_id: number;
  key_type: string;
  public_key: Uint8Array;
  private_key: Uint8Array;
  signature: Uint8Array | null;
};

export class CryptoKeyStore implements ICryptoKeyStore {
  constructor(private readonly db: IDatabase) {}

  async getIdentityPrivateKey(): Promise<Uint8Array | null> {
    const row = await this.db.getFirst<{ identity_key_private: Uint8Array | null }>(
      `SELECT identity_key_private FROM local_identity WHERE id = 1`,
    );
    return row?.identity_key_private ?? null;
  }

  /**
   * The key lives in the local_identity row, so that row must exist first (saveLocalIdentity).
   * GC-17: an UPDATE that hits no row used to "succeed" silently and the key was never stored.
   */
  async saveIdentityPrivateKey(privateKey: Uint8Array): Promise<void> {
    const { changes } = await this.db.run(
      `UPDATE local_identity SET identity_key_private = ? WHERE id = 1`,
      [privateKey],
    );
    if (changes !== 1) {
      throw new IdentityKeyNotSavedError(changes);
    }
  }

  async getSignedPreKey(keyId: number): Promise<SignedPreKey | null> {
    const row = await this.db.getFirst<PreKeyRow>(
      `SELECT ${PREKEY_COLUMNS} FROM crypto_prekeys WHERE key_type = 'signed' AND key_id = ?`,
      [keyId],
    );
    if (!row) return null;
    return {
      keyId: row.key_id,
      publicKey: row.public_key,
      privateKey: row.private_key,
      signature: row.signature ?? new Uint8Array(0),
    };
  }

  async saveSignedPreKey(key: SignedPreKey): Promise<void> {
    await this.db.run(
      `INSERT OR REPLACE INTO crypto_prekeys
       (key_id, key_type, public_key, private_key, signature, consumed)
       VALUES (?, 'signed', ?, ?, ?, 0)`,
      [key.keyId, key.publicKey, key.privateKey, key.signature],
    );
  }

  async getOneTimePreKey(keyId: number): Promise<PreKey | null> {
    const row = await this.db.getFirst<PreKeyRow>(
      `SELECT ${PREKEY_COLUMNS} FROM crypto_prekeys WHERE key_type = 'onetime' AND key_id = ? AND consumed = 0`,
      [keyId],
    );
    if (!row) return null;
    return {
      keyId: row.key_id,
      publicKey: row.public_key,
      privateKey: row.private_key,
    };
  }

  async saveOneTimePreKeys(keys: PreKey[]): Promise<void> {
    if (keys.length === 0) return;
    await this.db.withTransaction(async () => {
      for (const k of keys) {
        await this.db.run(
          `INSERT OR REPLACE INTO crypto_prekeys
           (key_id, key_type, public_key, private_key, signature, consumed)
           VALUES (?, 'onetime', ?, ?, NULL, 0)`,
          [k.keyId, k.publicKey, k.privateKey],
        );
      }
    });
  }

  async removeOneTimePreKey(keyId: number): Promise<void> {
    await this.db.run(
      `UPDATE crypto_prekeys
       SET consumed = 1, private_key = X''
       WHERE key_type = 'onetime' AND key_id = ?`,
      [keyId],
    );
  }

  async getNextSignedPreKeyId(): Promise<number> {
    const row = await this.db.getFirst<{ m: number | null }>(
      `SELECT MAX(key_id) AS m FROM crypto_prekeys WHERE key_type = 'signed'`,
    );
    return (row?.m ?? 0) + 1;
  }

  async getNextOtkKeyId(): Promise<number> {
    const row = await this.db.getFirst<{ next_key_id: number }>(
      `SELECT next_key_id FROM otk_upload_state WHERE id = 1`,
    );
    return row?.next_key_id ?? 1;
  }

  async setNextOtkKeyId(nextId: number): Promise<void> {
    await this.db.run(
      `INSERT OR REPLACE INTO otk_upload_state (id, next_key_id) VALUES (1, ?)`,
      [nextId],
    );
  }

  async getKyberPreKey(keyId: number): Promise<StoredKyberPreKey | null> {
    const row = await this.db.getFirst<{
      key_id: number;
      is_last_resort: number;
      record: Uint8Array;
      public_key: Uint8Array;
      signature: Uint8Array;
      used: number;
    }>(
      `SELECT key_id, is_last_resort, record, public_key, signature, used
       FROM crypto_kyber_prekeys
       WHERE key_id = ? AND (is_last_resort = 1 OR used = 0)`,
      [keyId],
    );
    if (!row || row.record.length === 0) return null;
    return {
      keyId: row.key_id,
      isLastResort: row.is_last_resort === 1,
      record: row.record,
      publicKey: row.public_key,
      signature: row.signature,
      used: row.used === 1,
    };
  }

  async saveKyberPreKey(key: StoredKyberPreKey): Promise<void> {
    await this.db.run(
      `INSERT OR REPLACE INTO crypto_kyber_prekeys
       (key_id, is_last_resort, record, public_key, signature, used, created_at)
       VALUES (?, ?, ?, ?, ?, 0, ?)`,
      [key.keyId, key.isLastResort ? 1 : 0, key.record, key.publicKey, key.signature, Date.now()],
    );
  }

  async saveKyberPreKeys(keys: StoredKyberPreKey[]): Promise<void> {
    if (keys.length === 0) return;
    const now = Date.now();
    await this.db.withTransaction(async () => {
      for (const k of keys) {
        await this.db.run(
          `INSERT OR REPLACE INTO crypto_kyber_prekeys
           (key_id, is_last_resort, record, public_key, signature, used, created_at)
           VALUES (?, ?, ?, ?, ?, 0, ?)`,
          [k.keyId, k.isLastResort ? 1 : 0, k.record, k.publicKey, k.signature, now],
        );
      }
    });
  }

  async markKyberPreKeyUsed(keyId: number): Promise<void> {
    await this.db.run(
      `UPDATE crypto_kyber_prekeys
       SET used = 1, record = X''
       WHERE key_id = ? AND is_last_resort = 0`,
      [keyId],
    );
  }

  async hasLastResortKyberPreKey(): Promise<boolean> {
    const row = await this.db.getFirst<{ c: number }>(
      `SELECT COUNT(*) AS c FROM crypto_kyber_prekeys WHERE is_last_resort = 1`,
    );
    return (row?.c ?? 0) > 0;
  }

  async getNextKyberPreKeyId(): Promise<number> {
    const row = await this.db.getFirst<{ next_key_id: number }>(
      `SELECT next_key_id FROM kyber_upload_state WHERE id = 1`,
    );
    return row?.next_key_id ?? 1;
  }

  async setNextKyberPreKeyId(nextId: number): Promise<void> {
    await this.db.run(
      `INSERT OR REPLACE INTO kyber_upload_state (id, next_key_id) VALUES (1, ?)`,
      [nextId],
    );
  }

  async listOneTimePreKeys(): Promise<PreKey[]> {
    const rows = await this.db.getAll<PreKeyRow>(
      `SELECT ${PREKEY_COLUMNS} FROM crypto_prekeys WHERE key_type = 'onetime' AND consumed = 0`,
    );
    return rows.map((row) => ({
      keyId: row.key_id,
      publicKey: row.public_key,
      privateKey: row.private_key,
    }));
  }

  async listSignedPreKeys(): Promise<SignedPreKey[]> {
    const rows = await this.db.getAll<PreKeyRow>(
      `SELECT ${PREKEY_COLUMNS} FROM crypto_prekeys WHERE key_type = 'signed'`,
    );
    return rows.map((row) => ({
      keyId: row.key_id,
      publicKey: row.public_key,
      privateKey: row.private_key,
      signature: row.signature ?? new Uint8Array(0),
    }));
  }

  async listKyberPreKeys(): Promise<StoredKyberPreKey[]> {
    const rows = await this.db.getAll<{
      key_id: number;
      is_last_resort: number;
      record: Uint8Array;
      public_key: Uint8Array;
      signature: Uint8Array;
      used: number;
    }>(
      "SELECT key_id, is_last_resort, record, public_key, signature, used FROM crypto_kyber_prekeys WHERE is_last_resort = 1 OR used = 0",
    );
    return rows
      .filter((row) => row.record.length > 0)
      .map((row) => ({
        keyId: row.key_id,
        isLastResort: row.is_last_resort === 1,
        record: row.record,
        publicKey: row.public_key,
        signature: row.signature,
        used: row.used === 1,
      }));
  }
}
