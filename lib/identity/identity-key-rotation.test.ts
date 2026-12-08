import { describe, expect, it } from "vitest";

import type { IDatabase, SqlParams } from "@/lib/db/database-types";
import { MemorySenderKeyStore, type StoredSenderKey } from "@/lib/db/sender-key-store";
import { MemoryCryptoKeyStore, MemorySessionStore } from "@/lib/test/memory-stores";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";

import { HardwareKeys } from "./hardware-keys";
import { HardwareWrappedCryptoKeyStore, IdentityKeyProtector } from "./identity-key-protector";
import {
  HardwareWrappedSenderKeyStore,
  HardwareWrappedSessionStore,
  RECORD_PURPOSE_SENDER_KEY,
  RECORD_PURPOSE_SESSION,
  RecordCipher,
  RecordRotationError,
  RecordUnavailableError,
  memoryRecordRepo,
  rotateIdentityKeyAndRecords,
  senderKeyAad,
  sessionAad,
  sqlRecordRepo,
} from "./record-protection";
import { MemorySecretStorage, SoftwareKeyBackend } from "./software-keys";

const rnd = (n: number) => crypto.getRandomValues(new Uint8Array(n));

function senderKeyRow(over: Partial<StoredSenderKey> = {}): StoredSenderKey {
  return {
    groupId: crypto.randomUUID(),
    senderUserId: crypto.randomUUID(),
    senderDeviceId: crypto.randomUUID(),
    keyId: 1 + Math.floor(Math.random() * 1000),
    iteration: 0,
    chainKey: rnd(32),
    signingPublicKey: rnd(33),
    signingPrivateKey: rnd(32),
    isOwn: true,
    updatedAt: Date.now(),
    ...over,
  };
}

/** A phone's record stores with a hardware-wrapped identity key (fresh per call). */
async function phone() {
  const hw = new HardwareKeys({ native: new MemoryNativeKeyBackend("SE"), software: new SoftwareKeyBackend(new MemorySecretStorage()) });
  const keys = new HardwareWrappedCryptoKeyStore(new MemoryCryptoKeyStore(), new IdentityKeyProtector(hw));
  const firstKey = rnd(32);
  await keys.saveIdentityPrivateKey(firstKey);
  const cipher = new RecordCipher(() => keys.getIdentityPrivateKey());
  const rawSessions = new MemorySessionStore();
  const rawSenderKeys = new MemorySenderKeyStore();
  const sessions = new HardwareWrappedSessionStore(rawSessions, cipher);
  const senderKeys = new HardwareWrappedSenderKeyStore(rawSenderKeys, cipher);
  const peers = [crypto.randomUUID(), crypto.randomUUID()];
  const sessionData = peers.map(() => rnd(120));
  for (let i = 0; i < peers.length; i++) await sessions.save(peers[i]!, { peerDeviceId: peers[i]!, serialized: sessionData[i]! });
  const own = senderKeyRow();
  const theirs = senderKeyRow({ isOwn: false, signingPrivateKey: null });
  await senderKeys.upsert(own);
  await senderKeys.upsert(theirs);
  // A legacy (never sealed) row too.
  const legacyPeer = crypto.randomUUID();
  const legacyData = rnd(80);
  await rawSessions.save(legacyPeer, { peerDeviceId: legacyPeer, serialized: legacyData });
  return { hw, keys, firstKey, cipher, rawSessions, rawSenderKeys, sessions, senderKeys, peers, sessionData, own, theirs, legacyPeer, legacyData };
}

describe("rotateIdentityKeyAndRecords (memory stores)", () => {
  it("re-seals every session and sender-key secret under the new key; the old key opens nothing", async () => {
    const p = await phone();
    const newKey = rnd(32);
    const res = await rotateIdentityKeyAndRecords({ repo: memoryRecordRepo(p.rawSessions, p.rawSenderKeys), cryptoKeyStore: p.keys, newIdentityPrivateKey: newKey });
    expect(res).toEqual({ sessions: 3, senderKeys: 2 });
    expect(await p.keys.getIdentityPrivateKey()).toEqual(newKey);
    p.keys.forgetCachedIdentityKey(); // and from the hardware-wrapped blob too
    expect(await p.keys.getIdentityPrivateKey()).toEqual(newKey);

    for (let i = 0; i < p.peers.length; i++) expect((await p.sessions.get(p.peers[i]!))!.serialized).toEqual(p.sessionData[i]);
    expect((await p.sessions.get(p.legacyPeer))!.serialized).toEqual(p.legacyData);
    const own = (await p.senderKeys.getOwn(p.own.groupId, p.own.senderUserId, p.own.senderDeviceId))!;
    expect(own.chainKey).toEqual(p.own.chainKey);
    expect(own.signingPrivateKey).toEqual(p.own.signingPrivateKey);
    expect((await p.senderKeys.get(p.theirs.groupId, p.theirs.senderUserId, p.theirs.senderDeviceId))!.chainKey).toEqual(p.theirs.chainKey);

    // Every raw row is sealed and the OLD key cannot open any of them.
    const oldCipher = new RecordCipher(async () => new Uint8Array(p.firstKey));
    for (const r of await p.rawSessions.listAllRaw()) {
      expect(RecordCipher.isSealed(r.serialized)).toBe(true);
      await expect(oldCipher.open(RECORD_PURPOSE_SESSION, sessionAad(r.peerDeviceId), r.serialized)).rejects.toBeInstanceOf(RecordUnavailableError);
    }
    for (const r of await p.rawSenderKeys.listAllRaw()) {
      await expect(oldCipher.open(RECORD_PURPOSE_SENDER_KEY, senderKeyAad(r, "chain_key"), r.chainKey)).rejects.toBeInstanceOf(RecordUnavailableError);
      if (r.signingPrivateKey)
        await expect(oldCipher.open(RECORD_PURPOSE_SENDER_KEY, senderKeyAad(r, "signing_private_key"), r.signingPrivateKey)).rejects.toBeInstanceOf(
          RecordUnavailableError,
        );
    }
  });

  it("is all-or-nothing: a failure inside the transaction restores every record and the old key", async () => {
    const p = await phone();
    const before = await p.rawSessions.listAllRaw();
    const beforeSk = await p.rawSenderKeys.listAllRaw();
    await expect(
      rotateIdentityKeyAndRecords({
        repo: memoryRecordRepo(p.rawSessions, p.rawSenderKeys),
        cryptoKeyStore: p.keys,
        newIdentityPrivateKey: rnd(32),
        alsoInTransaction: async () => {
          throw new Error("disk full");
        },
      }),
    ).rejects.toThrow("disk full");
    expect(await p.rawSessions.listAllRaw()).toEqual(before);
    expect((await p.rawSenderKeys.listAllRaw()).map((r) => [r.chainKey, r.signingPrivateKey])).toEqual(beforeSk.map((r) => [r.chainKey, r.signingPrivateKey]));
    // The old key is back (cache dropped, stored blob restored) and every record still opens with it.
    p.keys.forgetCachedIdentityKey();
    expect(await p.keys.getIdentityPrivateKey()).toEqual(p.firstKey);
    for (let i = 0; i < p.peers.length; i++) expect((await p.sessions.get(p.peers[i]!))!.serialized).toEqual(p.sessionData[i]);
    expect((await p.senderKeys.getOwn(p.own.groupId, p.own.senderUserId, p.own.senderDeviceId))!.chainKey).toEqual(p.own.chainKey);
  });

  it("aborts before writing anything when a record does not open with the current key", async () => {
    const p = await phone();
    const corrupt = senderKeyRow();
    await p.rawSenderKeys.upsert({ ...corrupt, chainKey: await new RecordCipher(async () => rnd(32)).seal(RECORD_PURPOSE_SENDER_KEY, senderKeyAad(corrupt, "chain_key"), corrupt.chainKey) });
    const before = await p.rawSessions.listAllRaw();
    await expect(
      rotateIdentityKeyAndRecords({ repo: memoryRecordRepo(p.rawSessions, p.rawSenderKeys), cryptoKeyStore: p.keys, newIdentityPrivateKey: rnd(32) }),
    ).rejects.toBeInstanceOf(RecordUnavailableError);
    expect(await p.rawSessions.listAllRaw()).toEqual(before);
    p.keys.forgetCachedIdentityKey();
    expect(await p.keys.getIdentityPrivateKey()).toEqual(p.firstKey);
  });

  it("refuses without a current key or with the same key", async () => {
    const p = await phone();
    await expect(
      rotateIdentityKeyAndRecords({ repo: memoryRecordRepo(p.rawSessions, p.rawSenderKeys), cryptoKeyStore: p.keys, newIdentityPrivateKey: p.firstKey }),
    ).rejects.toBeInstanceOf(RecordRotationError);
    await expect(
      rotateIdentityKeyAndRecords({ repo: memoryRecordRepo(new MemorySessionStore(), new MemorySenderKeyStore()), cryptoKeyStore: new MemoryCryptoKeyStore(), newIdentityPrivateKey: rnd(32) }),
    ).rejects.toBeInstanceOf(RecordRotationError);
  });
});

/** Minimal transactional SQL fake: signal_sessions + sender_key_states + the identity key row. */
class FakeSqlDb {
  sessions: { peer_device_id: string; session_blob: Uint8Array }[] = [];
  senderKeys: { group_id: string; sender_user_id: string; sender_device_id: string; key_id: number; chain_key: Uint8Array; signing_private_key: Uint8Array | null }[] = [];
  identity: Uint8Array | null = null;
  transactions = 0;
  /** Runs before each UPDATE. */
  beforeUpdate: (() => void) | null = null;

  private snapshot() {
    return JSON.stringify({ s: this.sessions.map((r) => [r.peer_device_id, [...r.session_blob]]), k: this.senderKeys.map((r) => ({ ...r, chain_key: [...r.chain_key], signing_private_key: r.signing_private_key && [...r.signing_private_key] })), i: this.identity && [...this.identity] });
  }
  private restore(json: string) {
    const v = JSON.parse(json);
    this.sessions = v.s.map(([id, b]: [string, number[]]) => ({ peer_device_id: id, session_blob: Uint8Array.from(b) }));
    this.senderKeys = v.k.map((r: Record<string, unknown>) => ({ ...r, chain_key: Uint8Array.from(r.chain_key as number[]), signing_private_key: r.signing_private_key ? Uint8Array.from(r.signing_private_key as number[]) : null }));
    this.identity = v.i ? Uint8Array.from(v.i) : null;
  }

  asDb(): IDatabase {
    const eq = (a: Uint8Array, b: unknown) => b instanceof Uint8Array && Buffer.from(a).equals(Buffer.from(b));
    return {
      withTransaction: async <T,>(fn: () => Promise<T>) => {
        this.transactions++;
        const snap = this.snapshot();
        try {
          return await fn();
        } catch (e) {
          this.restore(snap);
          throw e;
        }
      },
      getAll: async <T,>(sql: string) => {
        if (sql.includes("FROM signal_sessions")) return this.sessions.map((r) => ({ ...r })) as T[];
        if (sql.includes("FROM sender_key_states")) return this.senderKeys.map((r) => ({ ...r })) as T[];
        throw new Error(sql);
      },
      run: async (sql: string, p: SqlParams = []) => {
        this.beforeUpdate?.();
        let changes = 0;
        if (sql.includes("UPDATE signal_sessions")) {
          for (const r of this.sessions)
            if (r.peer_device_id === p[1] && eq(r.session_blob, p[2])) {
              r.session_blob = p[0] as Uint8Array;
              changes++;
            }
        } else if (sql.includes("UPDATE sender_key_states")) {
          for (const r of this.senderKeys)
            if (r.group_id === p[2] && r.sender_user_id === p[3] && r.sender_device_id === p[4] && r.key_id === p[5] && eq(r.chain_key, p[6])) {
              r.chain_key = p[0] as Uint8Array;
              r.signing_private_key = p[1] as Uint8Array | null;
              changes++;
            }
        } else throw new Error(sql);
        return { changes, lastInsertRowId: 0 };
      },
    } as unknown as IDatabase;
  }
}

describe("rotateIdentityKeyAndRecords (SQL repo)", () => {
  async function setup() {
    const db = new FakeSqlDb();
    let key: Uint8Array = rnd(32);
    const keyStore = {
      getIdentityPrivateKey: async () => new Uint8Array(key),
      saveIdentityPrivateKey: async (k: Uint8Array) => {
        key = new Uint8Array(k);
        db.identity = key;
      },
    } as unknown as MemoryCryptoKeyStore;
    db.identity = key;
    const cipher = new RecordCipher(async () => new Uint8Array(key));
    const peer = crypto.randomUUID();
    const plain = rnd(64);
    db.sessions.push({ peer_device_id: peer, session_blob: await cipher.seal(RECORD_PURPOSE_SESSION, sessionAad(peer), plain) });
    const sk = senderKeyRow();
    db.senderKeys.push({
      group_id: sk.groupId,
      sender_user_id: sk.senderUserId,
      sender_device_id: sk.senderDeviceId,
      key_id: sk.keyId,
      chain_key: await cipher.seal(RECORD_PURPOSE_SENDER_KEY, senderKeyAad(sk, "chain_key"), sk.chainKey),
      signing_private_key: await cipher.seal(RECORD_PURPOSE_SENDER_KEY, senderKeyAad(sk, "signing_private_key"), sk.signingPrivateKey!),
    });
    return { db, keyStore, cipher, peer, plain, sk, currentKey: () => key };
  }

  it("re-seals inside ONE transaction together with the new key", async () => {
    const s = await setup();
    const newKey = rnd(32);
    expect(await rotateIdentityKeyAndRecords({ repo: sqlRecordRepo(s.db.asDb()), cryptoKeyStore: s.keyStore, newIdentityPrivateKey: newKey })).toEqual({ sessions: 1, senderKeys: 1 });
    expect(s.db.transactions).toBe(1);
    expect(s.db.identity).toEqual(newKey);
    expect(await s.cipher.open(RECORD_PURPOSE_SESSION, sessionAad(s.peer), s.db.sessions[0]!.session_blob)).toEqual(s.plain);
    expect(await s.cipher.open(RECORD_PURPOSE_SENDER_KEY, senderKeyAad(s.sk, "chain_key"), s.db.senderKeys[0]!.chain_key)).toEqual(s.sk.chainKey);
  });

  it("a row changed concurrently rolls the whole rotation back (records AND key)", async () => {
    const s = await setup();
    const oldKey = s.currentKey();
    const before = s.db.sessions[0]!.session_blob;
    let once = true;
    s.db.beforeUpdate = () => {
      if (once && s.db.senderKeys.length) {
        once = false;
        s.db.senderKeys[0]!.chain_key = rnd(60); // a concurrent save of the sender key
      }
    };
    await expect(rotateIdentityKeyAndRecords({ repo: sqlRecordRepo(s.db.asDb()), cryptoKeyStore: s.keyStore, newIdentityPrivateKey: rnd(32) })).rejects.toBeInstanceOf(
      RecordRotationError,
    );
    expect(s.db.identity).toEqual(oldKey);
    expect(s.db.sessions[0]!.session_blob).toEqual(before);
  });
});
