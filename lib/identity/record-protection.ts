/**
 * Hardware-bound wrapping of stored Signal session records and sender-key state (Phase 1,
 * decision 2026-12-06 (2)).
 *
 * Step 2 wrapped only the identity private key, so a copied database (with its SQLCipher key)
 * could still decrypt groups whose sender keys were already stored. Now every session blob, every
 * sender-key chain key and our own sender signing keys are sealed with a record key derived from
 * the hardware-unwrapped identity key:
 *
 *   recordKey(purpose) = HKDF-SHA256(ikm = identity private key, salt = "gdot/rec/v1", info = purpose)
 *   sealed            = "GRC" 0x01 || nonce(24) || XChaCha20-Poly1305(recordKey, nonce, aad, plaintext)
 *
 * The AAD binds the table, the row key and the field, so blobs cannot be swapped between rows.
 * No extra hardware operation or storage: when the identity key cannot be unwrapped (hardware key
 * gone, other phone) no record opens. Legacy (unsealed) rows are still readable and get sealed on
 * their next save, or all at once by {@link migrateRecordsToSealed} after unlock.
 */
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";

import type { SessionRecord } from "@/lib/crypto/types";
import type { IDatabase } from "@/lib/db/database-types";
import type { ICryptoKeyStore } from "@/lib/db/crypto-key-store";
import type { SignalAddress } from "@/lib/crypto/signal-crypto-provider";
import type { ILibSignalSenderKeyStore } from "@/lib/db/libsignal-sender-key-store";
import type { ISenderKeyStore, StoredSenderKey } from "@/lib/db/sender-key-store";
import type { ISessionStore } from "@/lib/db/session-store";

import { concatBytes, utf8, zeroize } from "./bytes";

const MAGIC = [0x47, 0x52, 0x43, 0x01] as const; // "GRC" v1
const NONCE = 24;
const TAG = 16;
const SALT = utf8("gdot/rec/v1");

export const RECORD_PURPOSE_SESSION = "gdot/rec/session/v1";
export const RECORD_PURPOSE_SENDER_KEY = "gdot/rec/sender-key/v1";

export class RecordUnavailableError extends Error {
  constructor(cause: unknown) {
    super(`stored record cannot be opened on this device: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "RecordUnavailableError";
  }
}

export class RecordCipher {
  /** `identityKey` returns the plaintext identity private key (hardware-unwrapped, cached while unlocked). */
  constructor(private readonly identityKey: () => Promise<Uint8Array | null>) {}

  static isSealed(blob: Uint8Array | null | undefined): boolean {
    return !!blob && blob.length >= MAGIC.length + NONCE + TAG && MAGIC.every((m, i) => blob[i] === m);
  }

  private async withKey<T>(purpose: string, fn: (key: Uint8Array) => T): Promise<T> {
    let ikm: Uint8Array | null;
    try {
      ikm = await this.identityKey();
    } catch (e) {
      throw new RecordUnavailableError(e);
    }
    if (!ikm || ikm.length === 0) throw new RecordUnavailableError("no identity key");
    const key = hkdf(sha256, ikm, SALT, utf8(purpose), 32);
    zeroize(ikm);
    try {
      return fn(key);
    } finally {
      zeroize(key);
    }
  }

  seal(purpose: string, aad: Uint8Array, plaintext: Uint8Array): Promise<Uint8Array> {
    return this.withKey(purpose, (key) => {
      const nonce = crypto.getRandomValues(new Uint8Array(NONCE));
      const ct = xchacha20poly1305(key, nonce, aad).encrypt(plaintext);
      return concatBytes(Uint8Array.from(MAGIC), nonce, ct);
    });
  }

  open(purpose: string, aad: Uint8Array, sealed: Uint8Array): Promise<Uint8Array> {
    if (!RecordCipher.isSealed(sealed)) return Promise.reject(new RecordUnavailableError("not a sealed record"));
    return this.withKey(purpose, (key) => {
      const nonce = sealed.slice(MAGIC.length, MAGIC.length + NONCE);
      try {
        return xchacha20poly1305(key, nonce, aad).decrypt(sealed.slice(MAGIC.length + NONCE));
      } catch (e) {
        throw new RecordUnavailableError(e);
      }
    });
  }
}

export function sessionAad(peerDeviceId: string): Uint8Array {
  return utf8(`signal_sessions|${peerDeviceId}`);
}

export function senderKeyAad(
  r: { groupId: string; senderUserId: string; senderDeviceId: string; keyId: number },
  field: "chain_key" | "signing_private_key",
): Uint8Array {
  return utf8(`sender_key_states|${r.groupId}|${r.senderUserId}|${r.senderDeviceId}|${r.keyId}|${field}`);
}

/** ISessionStore decorator: session blobs sealed at rest. */
export class HardwareWrappedSessionStore implements ISessionStore {
  constructor(
    private readonly inner: ISessionStore,
    private readonly cipher: RecordCipher,
  ) {}

  async get(peerDeviceId: string): Promise<SessionRecord | null> {
    const rec = await this.inner.get(peerDeviceId);
    if (!rec) return null;
    if (!RecordCipher.isSealed(rec.serialized)) return rec; // legacy row: sealed on its next save
    return {
      ...rec,
      serialized: await this.cipher.open(RECORD_PURPOSE_SESSION, sessionAad(peerDeviceId), rec.serialized),
    };
  }

  async save(peerDeviceId: string, record: SessionRecord): Promise<void> {
    const sealed = await this.cipher.seal(RECORD_PURPOSE_SESSION, sessionAad(peerDeviceId), record.serialized);
    await this.inner.save(peerDeviceId, { ...record, serialized: sealed });
  }

  delete(peerDeviceId: string): Promise<void> {
    return this.inner.delete(peerDeviceId);
  }

  deleteAll(): Promise<void> {
    return this.inner.deleteAll ? this.inner.deleteAll() : Promise.resolve();
  }

  async listAll(): Promise<SessionRecord[]> {
    if (!this.inner.listAll) return [];
    const rows = await this.inner.listAll();
    const out: SessionRecord[] = [];
    for (const rec of rows) {
      if (!RecordCipher.isSealed(rec.serialized)) {
        out.push(rec);
      } else {
        out.push({
          ...rec,
          serialized: await this.cipher.open(RECORD_PURPOSE_SESSION, sessionAad(rec.peerDeviceId), rec.serialized),
        });
      }
    }
    return out;
  }
}

/** ISenderKeyStore decorator: chain keys and our own signing keys sealed at rest (public keys stay plain). */
export class HardwareWrappedSenderKeyStore implements ISenderKeyStore {
  constructor(
    private readonly inner: ISenderKeyStore,
    private readonly cipher: RecordCipher,
  ) {}

  private async openRow(row: StoredSenderKey | null): Promise<StoredSenderKey | null> {
    if (!row) return null;
    const chainKey = RecordCipher.isSealed(row.chainKey)
      ? await this.cipher.open(RECORD_PURPOSE_SENDER_KEY, senderKeyAad(row, "chain_key"), row.chainKey)
      : row.chainKey;
    const signingPrivateKey =
      row.signingPrivateKey && RecordCipher.isSealed(row.signingPrivateKey)
        ? await this.cipher.open(RECORD_PURPOSE_SENDER_KEY, senderKeyAad(row, "signing_private_key"), row.signingPrivateKey)
        : row.signingPrivateKey;
    return { ...row, chainKey, signingPrivateKey };
  }

  async upsert(row: StoredSenderKey): Promise<void> {
    const chainKey = await this.cipher.seal(RECORD_PURPOSE_SENDER_KEY, senderKeyAad(row, "chain_key"), row.chainKey);
    const signingPrivateKey =
      row.isOwn && row.signingPrivateKey
        ? await this.cipher.seal(RECORD_PURPOSE_SENDER_KEY, senderKeyAad(row, "signing_private_key"), row.signingPrivateKey)
        : null;
    await this.inner.upsert({ ...row, chainKey, signingPrivateKey });
  }

  async get(groupId: string, senderUserId: string, senderDeviceId: string, keyId?: number): Promise<StoredSenderKey | null> {
    return this.openRow(await this.inner.get(groupId, senderUserId, senderDeviceId, keyId));
  }

  async getOwn(groupId: string, senderUserId: string, senderDeviceId: string): Promise<StoredSenderKey | null> {
    return this.openRow(await this.inner.getOwn(groupId, senderUserId, senderDeviceId));
  }

  async listForGroup(groupId: string): Promise<StoredSenderKey[]> {
    const rows = await this.inner.listForGroup(groupId);
    const out: StoredSenderKey[] = [];
    for (const r of rows) out.push((await this.openRow(r))!);
    return out;
  }

  deleteOwn(groupId: string, senderUserId: string, senderDeviceId: string): Promise<void> {
    return this.inner.deleteOwn(groupId, senderUserId, senderDeviceId);
  }
}

export function libSignalSenderKeyAad(sender: SignalAddress, distributionId: string): Uint8Array {
  return utf8(`libsignal_sender_keys|${sender.name}|${sender.deviceId}|${distributionId}`);
}

/** ILibSignalSenderKeyStore decorator: libsignal sender-key records sealed at rest. */
export class HardwareWrappedLibSignalSenderKeyStore implements ILibSignalSenderKeyStore {
  constructor(
    private readonly inner: ILibSignalSenderKeyStore,
    private readonly cipher: RecordCipher,
  ) {}

  async loadSenderKey(sender: SignalAddress, distributionId: string): Promise<Uint8Array | null> {
    const rec = await this.inner.loadSenderKey(sender, distributionId);
    if (!rec) return null;
    if (!RecordCipher.isSealed(rec)) return rec;
    return this.cipher.open(RECORD_PURPOSE_SENDER_KEY, libSignalSenderKeyAad(sender, distributionId), rec);
  }

  async saveSenderKey(sender: SignalAddress, distributionId: string, record: Uint8Array): Promise<void> {
    const sealed = await this.cipher.seal(RECORD_PURPOSE_SENDER_KEY, libSignalSenderKeyAad(sender, distributionId), record);
    await this.inner.saveSenderKey(sender, distributionId, sealed);
  }

  getGroupDistributionId(groupId: string): Promise<string | null> {
    return this.inner.getGroupDistributionId(groupId);
  }

  setGroupDistributionId(groupId: string, distributionId: string): Promise<void> {
    return this.inner.setGroupDistributionId(groupId, distributionId);
  }

  deleteGroupDistributionId(groupId: string): Promise<void> {
    return this.inner.deleteGroupDistributionId(groupId);
  }

  deleteAll(): Promise<void> {
    return this.inner.deleteAll();
  }

  async listSenderKeys(): Promise<{ sender: SignalAddress; distributionId: string; record: Uint8Array }[]> {
    if (!this.inner.listSenderKeys) return [];
    const rows = await this.inner.listSenderKeys();
    const out: { sender: SignalAddress; distributionId: string; record: Uint8Array }[] = [];
    for (const row of rows) {
      const record = RecordCipher.isSealed(row.record)
        ? await this.cipher.open(RECORD_PURPOSE_SENDER_KEY, libSignalSenderKeyAad(row.sender, row.distributionId), row.record)
        : row.record;
      out.push({ ...row, record });
    }
    return out;
  }
}

/**
 * One-time eager pass over the SQLCipher tables: seal every legacy session blob and sender-key
 * secret in place (single UPDATE per row, guarded on the old value so a concurrent save wins).
 * Idempotent; returns how many rows it sealed.
 */
export async function migrateRecordsToSealed(db: IDatabase, cipher: RecordCipher): Promise<{ sessions: number; senderKeys: number }> {
  let sessions = 0;
  let senderKeys = 0;
  const sessionRows = await db.getAll<{ peer_device_id: string; session_blob: Uint8Array }>(
    `SELECT peer_device_id, session_blob FROM signal_sessions`,
  );
  for (const r of sessionRows) {
    if (RecordCipher.isSealed(r.session_blob)) continue;
    const sealed = await cipher.seal(RECORD_PURPOSE_SESSION, sessionAad(r.peer_device_id), r.session_blob);
    await db.run(`UPDATE signal_sessions SET session_blob = ? WHERE peer_device_id = ? AND session_blob = ?`, [
      sealed,
      r.peer_device_id,
      r.session_blob,
    ]);
    sessions++;
  }
  const skRows = await db.getAll<{
    group_id: string;
    sender_user_id: string;
    sender_device_id: string;
    key_id: number;
    chain_key: Uint8Array;
    signing_private_key: Uint8Array | null;
  }>(`SELECT group_id, sender_user_id, sender_device_id, key_id, chain_key, signing_private_key FROM sender_key_states`);
  for (const r of skRows) {
    const id = { groupId: r.group_id, senderUserId: r.sender_user_id, senderDeviceId: r.sender_device_id, keyId: r.key_id };
    const sealChain = r.chain_key && r.chain_key.length > 0 && !RecordCipher.isSealed(r.chain_key);
    const sealPriv = !!r.signing_private_key && r.signing_private_key.length > 0 && !RecordCipher.isSealed(r.signing_private_key);
    if (!sealChain && !sealPriv) continue;
    const chain = sealChain ? await cipher.seal(RECORD_PURPOSE_SENDER_KEY, senderKeyAad(id, "chain_key"), r.chain_key) : r.chain_key;
    const priv = sealPriv
      ? await cipher.seal(RECORD_PURPOSE_SENDER_KEY, senderKeyAad(id, "signing_private_key"), r.signing_private_key!)
      : r.signing_private_key;
    await db.run(
      `UPDATE sender_key_states SET chain_key = ?, signing_private_key = ?
       WHERE group_id = ? AND sender_user_id = ? AND sender_device_id = ? AND key_id = ? AND chain_key = ?`,
      [chain, priv, r.group_id, r.sender_user_id, r.sender_device_id, r.key_id, r.chain_key],
    );
    senderKeys++;
  }
  return { sessions, senderKeys };
}

// ---------------------------------------------------------------------------------------------
// Identity-key rotation (decision 2026-12-06 round 3, item 2): every record key is derived from
// the identity private key, so rotating that key must re-seal EVERY session record and sender-key
// secret under the new key — atomically with saving the new key, or nothing changes.
// ---------------------------------------------------------------------------------------------

type SenderKeyId = { groupId: string; senderUserId: string; senderDeviceId: string; keyId: number };

/** Raw (still sealed) record storage, enumerable and updatable in one transaction. */
export interface SealedRecordRepo {
  sessions(): Promise<{ peerDeviceId: string; blob: Uint8Array }[]>;
  senderKeys(): Promise<{ id: SenderKeyId; chainKey: Uint8Array; signingPrivateKey: Uint8Array | null }[]>;
  /** Run `fn` atomically (all writes or none). */
  transaction<T>(fn: () => Promise<T>): Promise<T>;
  /** True when the transaction also rolls back the identity-key store (same SQLCipher DB). */
  readonly coversKeyStore: boolean;
  /** Guarded write: must fail if the row no longer holds `oldBlob`. */
  updateSession(peerDeviceId: string, oldBlob: Uint8Array, blob: Uint8Array): Promise<void>;
  updateSenderKey(id: SenderKeyId, oldChainKey: Uint8Array, chainKey: Uint8Array, signingPrivateKey: Uint8Array | null): Promise<void>;
  libSignalSenderKeys?(): Promise<{ sender: SignalAddress; distributionId: string; record: Uint8Array }[]>;
  updateLibSignalSenderKey?(sender: SignalAddress, distributionId: string, oldRecord: Uint8Array, record: Uint8Array): Promise<void>;
}

export class RecordRotationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecordRotationError";
  }
}

/** The app's SQLCipher tables. */
export function sqlRecordRepo(db: IDatabase): SealedRecordRepo {
  return {
    async sessions() {
      const rows = await db.getAll<{ peer_device_id: string; session_blob: Uint8Array }>(`SELECT peer_device_id, session_blob FROM signal_sessions`);
      return rows.map((r) => ({ peerDeviceId: r.peer_device_id, blob: r.session_blob }));
    },
    async senderKeys() {
      const rows = await db.getAll<{
        group_id: string;
        sender_user_id: string;
        sender_device_id: string;
        key_id: number;
        chain_key: Uint8Array;
        signing_private_key: Uint8Array | null;
      }>(`SELECT group_id, sender_user_id, sender_device_id, key_id, chain_key, signing_private_key FROM sender_key_states`);
      return rows.map((r) => ({
        id: { groupId: r.group_id, senderUserId: r.sender_user_id, senderDeviceId: r.sender_device_id, keyId: r.key_id },
        chainKey: r.chain_key,
        signingPrivateKey: r.signing_private_key,
      }));
    },
    transaction: (fn) => db.withTransaction(fn),
    coversKeyStore: true,
    async updateSession(peerDeviceId, oldBlob, blob) {
      const r = await db.run(`UPDATE signal_sessions SET session_blob = ? WHERE peer_device_id = ? AND session_blob = ?`, [blob, peerDeviceId, oldBlob]);
      if (r.changes !== 1) throw new RecordRotationError(`session ${peerDeviceId} changed during rotation`);
    },
    async updateSenderKey(id, oldChainKey, chainKey, signingPrivateKey) {
      const r = await db.run(
        `UPDATE sender_key_states SET chain_key = ?, signing_private_key = ?
         WHERE group_id = ? AND sender_user_id = ? AND sender_device_id = ? AND key_id = ? AND chain_key = ?`,
        [chainKey, signingPrivateKey, id.groupId, id.senderUserId, id.senderDeviceId, id.keyId, oldChainKey],
      );
      if (r.changes !== 1) throw new RecordRotationError(`sender key ${id.groupId}/${id.senderDeviceId}/${id.keyId} changed during rotation`);
    },
    async libSignalSenderKeys() {
      try {
        const rows = await db.getAll<{ sender_name: string; sender_device_id: number; distribution_id: string; record_blob: Uint8Array }>(`SELECT sender_name, sender_device_id, distribution_id, record_blob FROM libsignal_sender_keys`);
        return rows.map((r) => ({ sender: { name: r.sender_name, deviceId: r.sender_device_id }, distributionId: r.distribution_id, record: r.record_blob }));
      } catch {
        return [];
      }
    },
    async updateLibSignalSenderKey(sender, distributionId, oldRecord, record) {
      const r = await db.run(`UPDATE libsignal_sender_keys SET record_blob = ? WHERE sender_name = ? AND sender_device_id = ? AND distribution_id = ? AND record_blob = ?`, [record, sender.name, sender.deviceId, distributionId, oldRecord]);
      if (r.changes !== 1) throw new RecordRotationError(`libsignal sender key ${sender.name}/${distributionId} changed during rotation`);
    },
  };
}

type RawSessionStore = { listAllRaw(): Promise<SessionRecord[]>; save(peerDeviceId: string, r: SessionRecord): Promise<void>; get(peerDeviceId: string): Promise<SessionRecord | null> };
type RawSenderKeyStore = {
  listAllRaw(): Promise<StoredSenderKey[]>;
  replaceSecretsRaw(id: SenderKeyId, chainKey: Uint8Array, signingPrivateKey: Uint8Array | null): Promise<void>;
};

/**
 * In-memory stores (tests / server E2E). Writes are applied only after every record has been
 * re-sealed (so a failing record leaves everything untouched); "atomic" within one JS task.
 */
type RawLibSignalSenderKeyStore = {
  listAllRaw(): Promise<{ sender: SignalAddress; distributionId: string; record: Uint8Array }[]>;
  loadSenderKey(sender: SignalAddress, distributionId: string): Promise<Uint8Array | null>;
  saveSenderKey(sender: SignalAddress, distributionId: string, record: Uint8Array): Promise<void>;
};

export function memoryRecordRepo(sessions: RawSessionStore, senderKeys: RawSenderKeyStore, libSignalSenderKeys?: RawLibSignalSenderKeyStore): SealedRecordRepo {
  const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
  let undo: (() => Promise<void>)[] | null = null;
  return {
    async sessions() {
      return (await sessions.listAllRaw()).map((r) => ({ peerDeviceId: r.peerDeviceId, blob: r.serialized }));
    },
    async senderKeys() {
      return (await senderKeys.listAllRaw()).map((r) => ({
        id: { groupId: r.groupId, senderUserId: r.senderUserId, senderDeviceId: r.senderDeviceId, keyId: r.keyId },
        chainKey: r.chainKey,
        signingPrivateKey: r.signingPrivateKey,
      }));
    },
    coversKeyStore: false,
    /** Undo log: on failure every write made inside is reverted (newest first). */
    async transaction(fn) {
      undo = [];
      try {
        return await fn();
      } catch (e) {
        for (const u of undo.reverse()) await u();
        throw e;
      } finally {
        undo = null;
      }
    },
    async updateSession(peerDeviceId, oldBlob, blob) {
      const cur = await sessions.get(peerDeviceId);
      if (!cur || !same(cur.serialized, oldBlob)) throw new RecordRotationError(`session ${peerDeviceId} changed during rotation`);
      await sessions.save(peerDeviceId, { peerDeviceId, serialized: blob });
      undo?.push(() => sessions.save(peerDeviceId, cur));
    },
    async updateSenderKey(id, oldChainKey, chainKey, signingPrivateKey) {
      const cur = (await senderKeys.listAllRaw()).find(
        (r) => r.groupId === id.groupId && r.senderUserId === id.senderUserId && r.senderDeviceId === id.senderDeviceId && r.keyId === id.keyId,
      );
      if (!cur || !same(cur.chainKey, oldChainKey)) throw new RecordRotationError(`sender key ${id.groupId}/${id.senderDeviceId}/${id.keyId} changed during rotation`);
      await senderKeys.replaceSecretsRaw(id, chainKey, signingPrivateKey);
      undo?.push(() => senderKeys.replaceSecretsRaw(id, cur.chainKey, cur.signingPrivateKey));
    },
    async libSignalSenderKeys() {
      return libSignalSenderKeys ? libSignalSenderKeys.listAllRaw() : [];
    },
    async updateLibSignalSenderKey(sender, distributionId, oldRecord, record) {
      if (!libSignalSenderKeys) return;
      const cur = await libSignalSenderKeys.loadSenderKey(sender, distributionId);
      if (!cur || !same(cur, oldRecord)) throw new RecordRotationError(`libsignal sender key ${sender.name}/${distributionId} changed during rotation`);
      await libSignalSenderKeys.saveSenderKey(sender, distributionId, record);
      undo?.push(() => libSignalSenderKeys.saveSenderKey(sender, distributionId, cur));
    },
  };
}

/**
 * Rotate the identity private key and re-seal every record under it, atomically:
 *  1. open every sealed record with the CURRENT key and seal it with the NEW key (no writes yet —
 *     a record that does not open aborts the rotation and nothing changes);
 *  2. in one transaction, write every re-sealed record, save the new key, and run `alsoInTransaction`
 *     (e.g. saving the new local identity public key).
 * Unsealed legacy rows are sealed with the new key on the way.
 */
export async function rotateIdentityKeyAndRecords(params: {
  repo: SealedRecordRepo;
  cryptoKeyStore: ICryptoKeyStore & { forgetCachedIdentityKey?: () => void };
  newIdentityPrivateKey: Uint8Array;
  alsoInTransaction?: () => Promise<void>;
}): Promise<{ sessions: number; senderKeys: number }> {
  const { repo, cryptoKeyStore } = params;
  const oldKey = await cryptoKeyStore.getIdentityPrivateKey();
  if (!oldKey) throw new RecordRotationError("no current identity key");
  const newKey = new Uint8Array(params.newIdentityPrivateKey);
  if (newKey.length === oldKey.length && newKey.every((b, i) => b === oldKey[i])) throw new RecordRotationError("new identity key equals the current one");
  const from = new RecordCipher(async () => new Uint8Array(oldKey));
  const to = new RecordCipher(async () => new Uint8Array(newKey));
  const reseal = async (purpose: string, aad: Uint8Array, blob: Uint8Array) =>
    to.seal(purpose, aad, RecordCipher.isSealed(blob) ? await from.open(purpose, aad, blob) : blob);

  try {
    const sessionWrites: { peerDeviceId: string; old: Uint8Array; blob: Uint8Array }[] = [];
    for (const r of await repo.sessions()) {
      sessionWrites.push({ peerDeviceId: r.peerDeviceId, old: r.blob, blob: await reseal(RECORD_PURPOSE_SESSION, sessionAad(r.peerDeviceId), r.blob) });
    }
    const skWrites: { id: SenderKeyId; old: Uint8Array; chain: Uint8Array; priv: Uint8Array | null }[] = [];
    for (const r of await repo.senderKeys()) {
      const chain = r.chainKey.length > 0 ? await reseal(RECORD_PURPOSE_SENDER_KEY, senderKeyAad(r.id, "chain_key"), r.chainKey) : r.chainKey;
      const priv =
        r.signingPrivateKey && r.signingPrivateKey.length > 0
          ? await reseal(RECORD_PURPOSE_SENDER_KEY, senderKeyAad(r.id, "signing_private_key"), r.signingPrivateKey)
          : r.signingPrivateKey;
      skWrites.push({ id: r.id, old: r.chainKey, chain, priv });
    }
    const lsSkWrites: { sender: SignalAddress; distributionId: string; old: Uint8Array; blob: Uint8Array }[] = [];
    if (repo.libSignalSenderKeys && repo.updateLibSignalSenderKey) {
      for (const r of await repo.libSignalSenderKeys()) {
        const blob = await reseal(RECORD_PURPOSE_SENDER_KEY, libSignalSenderKeyAad(r.sender, r.distributionId), r.record);
        lsSkWrites.push({ sender: r.sender, distributionId: r.distributionId, old: r.record, blob });
      }
    }
    let savedNewKey = false;
    try {
      await repo.transaction(async () => {
        for (const w of sessionWrites) await repo.updateSession(w.peerDeviceId, w.old, w.blob);
        for (const w of skWrites) await repo.updateSenderKey(w.id, w.old, w.chain, w.priv);
        for (const w of lsSkWrites) await repo.updateLibSignalSenderKey!(w.sender, w.distributionId, w.old, w.blob);
        await cryptoKeyStore.saveIdentityPrivateKey(newKey);
        savedNewKey = true;
        await params.alsoInTransaction?.();
      });
    } catch (e) {
      // Stores outside the DB transaction: put the old key back explicitly.
      if (savedNewKey && !repo.coversKeyStore) await cryptoKeyStore.saveIdentityPrivateKey(oldKey);
      throw e;
    }
    return { sessions: sessionWrites.length, senderKeys: skWrites.length };
  } catch (e) {
    // A rolled-back transaction must not leave the NEW key cached in memory.
    cryptoKeyStore.forgetCachedIdentityKey?.();
    throw e;
  } finally {
    zeroize(oldKey, newKey);
  }
}
