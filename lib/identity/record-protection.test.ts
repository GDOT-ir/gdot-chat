import { describe, expect, it } from "vitest";

import type { IDatabase, SqlParams } from "@/lib/db/database-types";
import { MemorySenderKeyStore, type StoredSenderKey } from "@/lib/db/sender-key-store";
import { MemorySessionStore } from "@/lib/test/memory-stores";

import {
  HardwareWrappedSenderKeyStore,
  HardwareWrappedSessionStore,
  RECORD_PURPOSE_SENDER_KEY,
  RECORD_PURPOSE_SESSION,
  RecordCipher,
  RecordUnavailableError,
  migrateRecordsToSealed,
  senderKeyAad,
  sessionAad,
} from "./record-protection";

const rnd = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const contains = (hay: Uint8Array, needle: Uint8Array) => Buffer.from(hay).includes(Buffer.from(needle));

/** A key source like HardwareWrappedCryptoKeyStore: returns a fresh copy; `lose()` = hardware key gone. */
function keySource() {
  let key: Uint8Array | null = rnd(32);
  return {
    get: async () => {
      if (!key) throw new Error("hardware key gone");
      return new Uint8Array(key);
    },
    lose: () => {
      key = null;
    },
  };
}

function senderKeyRow(over: Partial<StoredSenderKey> = {}): StoredSenderKey {
  return {
    groupId: crypto.randomUUID(),
    senderUserId: crypto.randomUUID(),
    senderDeviceId: crypto.randomUUID(),
    keyId: 7,
    iteration: 3,
    chainKey: rnd(32),
    signingPublicKey: rnd(33),
    signingPrivateKey: rnd(32),
    isOwn: true,
    updatedAt: Date.now(),
    ...over,
  };
}

describe("RecordCipher", () => {
  it("round-trips, binds the AAD, and never stores the plaintext", async () => {
    const ks = keySource();
    const c = new RecordCipher(ks.get);
    const pt = rnd(200);
    const sealed = await c.seal(RECORD_PURPOSE_SESSION, sessionAad("d1"), pt);
    expect(RecordCipher.isSealed(sealed)).toBe(true);
    expect(contains(sealed, pt.slice(0, 32))).toBe(false);
    expect(await c.open(RECORD_PURPOSE_SESSION, sessionAad("d1"), sealed)).toEqual(pt);
    // Moved to another row / another purpose / tampered → refused.
    await expect(c.open(RECORD_PURPOSE_SESSION, sessionAad("d2"), sealed)).rejects.toBeInstanceOf(RecordUnavailableError);
    await expect(c.open(RECORD_PURPOSE_SENDER_KEY, sessionAad("d1"), sealed)).rejects.toBeInstanceOf(RecordUnavailableError);
    const bad = new Uint8Array(sealed);
    bad[bad.length - 1] ^= 1;
    await expect(c.open(RECORD_PURPOSE_SESSION, sessionAad("d1"), bad)).rejects.toBeInstanceOf(RecordUnavailableError);
    // Fresh nonce per seal.
    expect(await c.seal(RECORD_PURPOSE_SESSION, sessionAad("d1"), pt)).not.toEqual(sealed);
  });

  it("another device key (copied DB) or a lost hardware key cannot open records", async () => {
    const ks = keySource();
    const sealed = await new RecordCipher(ks.get).seal(RECORD_PURPOSE_SESSION, sessionAad("d"), rnd(64));
    await expect(new RecordCipher(keySource().get).open(RECORD_PURPOSE_SESSION, sessionAad("d"), sealed)).rejects.toBeInstanceOf(
      RecordUnavailableError,
    );
    ks.lose();
    await expect(new RecordCipher(ks.get).open(RECORD_PURPOSE_SESSION, sessionAad("d"), sealed)).rejects.toBeInstanceOf(
      RecordUnavailableError,
    );
    await expect(new RecordCipher(async () => null).seal(RECORD_PURPOSE_SESSION, sessionAad("d"), rnd(4))).rejects.toBeInstanceOf(
      RecordUnavailableError,
    );
  });

  it("isSealed only accepts the magic header with a full nonce + tag", () => {
    expect(RecordCipher.isSealed(new TextEncoder().encode('{"session":1}'))).toBe(false);
    expect(RecordCipher.isSealed(rnd(32).map((b, i) => (i === 0 ? 0 : b)))).toBe(false);
    expect(RecordCipher.isSealed(Uint8Array.from([0x47, 0x52, 0x43, 0x01, 1, 2]))).toBe(false);
    expect(RecordCipher.isSealed(null)).toBe(false);
  });
});

describe("HardwareWrappedSessionStore", () => {
  it("seals at rest, opens on read, and still reads legacy plaintext rows", async () => {
    const ks = keySource();
    const raw = new MemorySessionStore();
    const store = new HardwareWrappedSessionStore(raw, new RecordCipher(ks.get));
    const peer = crypto.randomUUID();
    const blob = new TextEncoder().encode(JSON.stringify({ chain: crypto.randomUUID() }));
    await store.save(peer, { peerDeviceId: peer, serialized: blob });
    const atRest = (await raw.get(peer))!.serialized;
    expect(RecordCipher.isSealed(atRest)).toBe(true);
    expect(contains(atRest, blob.slice(0, 16))).toBe(false);
    expect((await store.get(peer))!.serialized).toEqual(blob);

    // Legacy row written before the upgrade: readable as is, sealed on the next save.
    const legacyPeer = crypto.randomUUID();
    await raw.save(legacyPeer, { peerDeviceId: legacyPeer, serialized: blob });
    expect((await store.get(legacyPeer))!.serialized).toEqual(blob);
    expect(RecordCipher.isSealed((await raw.get(legacyPeer))!.serialized)).toBe(false); // no re-save on read
    await store.save(legacyPeer, (await store.get(legacyPeer))!);
    expect(RecordCipher.isSealed((await raw.get(legacyPeer))!.serialized)).toBe(true);

    // A row copied to another peer id does not open there.
    await raw.save(legacyPeer, { peerDeviceId: legacyPeer, serialized: atRest });
    await expect(store.get(legacyPeer)).rejects.toBeInstanceOf(RecordUnavailableError);

    await store.delete(peer);
    expect(await store.get(peer)).toBeNull();
    ks.lose();
    await expect(store.get(crypto.randomUUID())).resolves.toBeNull();
  });
});

describe("HardwareWrappedSenderKeyStore", () => {
  it("seals chain keys and own signing keys, keeps public keys plain, opens on every read path", async () => {
    const ks = keySource();
    const raw = new MemorySenderKeyStore();
    const store = new HardwareWrappedSenderKeyStore(raw, new RecordCipher(ks.get));
    const own = senderKeyRow();
    const peer = senderKeyRow({ groupId: own.groupId, isOwn: false, signingPrivateKey: null, keyId: 9 });
    await store.upsert(own);
    await store.upsert(peer);

    const rawOwn = (await raw.getOwn(own.groupId, own.senderUserId, own.senderDeviceId))!;
    expect(RecordCipher.isSealed(rawOwn.chainKey)).toBe(true);
    expect(RecordCipher.isSealed(rawOwn.signingPrivateKey)).toBe(true);
    expect(rawOwn.signingPublicKey).toEqual(own.signingPublicKey);
    expect(contains(rawOwn.chainKey, own.chainKey)).toBe(false);

    const gotOwn = (await store.getOwn(own.groupId, own.senderUserId, own.senderDeviceId))!;
    expect(gotOwn.chainKey).toEqual(own.chainKey);
    expect(gotOwn.signingPrivateKey).toEqual(own.signingPrivateKey);
    expect((await store.get(peer.groupId, peer.senderUserId, peer.senderDeviceId, 9))!.chainKey).toEqual(peer.chainKey);
    expect((await store.get(peer.groupId, peer.senderUserId, peer.senderDeviceId))!.signingPrivateKey).toBeNull();
    const listed = await store.listForGroup(own.groupId);
    expect(listed.map((r) => Buffer.from(r.chainKey).toString("hex")).sort()).toEqual(
      [own.chainKey, peer.chainKey].map((k) => Buffer.from(k).toString("hex")).sort(),
    );

    // A chain key swapped between rows does not open.
    await raw.upsert({ ...peer, chainKey: rawOwn.chainKey });
    await expect(store.get(peer.groupId, peer.senderUserId, peer.senderDeviceId, 9)).rejects.toBeInstanceOf(RecordUnavailableError);

    // Legacy plaintext row: readable.
    const legacy = senderKeyRow({ isOwn: false, signingPrivateKey: null });
    await raw.upsert(legacy);
    expect((await store.get(legacy.groupId, legacy.senderUserId, legacy.senderDeviceId))!.chainKey).toEqual(legacy.chainKey);

    // Hardware key gone → old group state is unusable.
    ks.lose();
    await expect(store.getOwn(own.groupId, own.senderUserId, own.senderDeviceId)).rejects.toBeInstanceOf(RecordUnavailableError);
    await store.deleteOwn(own.groupId, own.senderUserId, own.senderDeviceId);
    expect(await raw.getOwn(own.groupId, own.senderUserId, own.senderDeviceId)).toBeNull();
  });
});

/** Minimal in-memory stand-in for the two SQLCipher tables, answering exactly the migration's SQL. */
class FakeRecordDb {
  sessions: { peer_device_id: string; session_blob: Uint8Array }[] = [];
  senderKeys: {
    group_id: string;
    sender_user_id: string;
    sender_device_id: string;
    key_id: number;
    chain_key: Uint8Array;
    signing_private_key: Uint8Array | null;
  }[] = [];
  /** Runs before each UPDATE (simulates a concurrent save racing the migration). */
  beforeUpdate: (() => void) | null = null;

  asDb(): IDatabase {
    const eq = (a: Uint8Array, b: unknown) => b instanceof Uint8Array && Buffer.from(a).equals(Buffer.from(b));
    return {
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
            if (
              r.group_id === p[2] &&
              r.sender_user_id === p[3] &&
              r.sender_device_id === p[4] &&
              r.key_id === p[5] &&
              eq(r.chain_key, p[6])
            ) {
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

describe("migrateRecordsToSealed", () => {
  it("seals every legacy row once, is idempotent, and the stores read the result", async () => {
    const ks = keySource();
    const cipher = new RecordCipher(ks.get);
    const fake = new FakeRecordDb();
    const peer = crypto.randomUUID();
    const blob = new TextEncoder().encode('{"legacy":true}');
    fake.sessions.push({ peer_device_id: peer, session_blob: blob });
    const row = senderKeyRow();
    fake.senderKeys.push({
      group_id: row.groupId,
      sender_user_id: row.senderUserId,
      sender_device_id: row.senderDeviceId,
      key_id: row.keyId,
      chain_key: row.chainKey,
      signing_private_key: row.signingPrivateKey,
    });
    const peerRow = senderKeyRow({ isOwn: false, signingPrivateKey: null });
    fake.senderKeys.push({
      group_id: peerRow.groupId,
      sender_user_id: peerRow.senderUserId,
      sender_device_id: peerRow.senderDeviceId,
      key_id: peerRow.keyId,
      chain_key: peerRow.chainKey,
      signing_private_key: null,
    });

    expect(await migrateRecordsToSealed(fake.asDb(), cipher)).toEqual({ sessions: 1, senderKeys: 2 });
    expect(RecordCipher.isSealed(fake.sessions[0]!.session_blob)).toBe(true);
    expect(await cipher.open(RECORD_PURPOSE_SESSION, sessionAad(peer), fake.sessions[0]!.session_blob)).toEqual(blob);
    const [sk, skPeer] = fake.senderKeys;
    expect(await cipher.open(RECORD_PURPOSE_SENDER_KEY, senderKeyAad(row, "chain_key"), sk!.chain_key)).toEqual(row.chainKey);
    expect(await cipher.open(RECORD_PURPOSE_SENDER_KEY, senderKeyAad(row, "signing_private_key"), sk!.signing_private_key!)).toEqual(
      row.signingPrivateKey,
    );
    expect(skPeer!.signing_private_key).toBeNull();
    expect(await cipher.open(RECORD_PURPOSE_SENDER_KEY, senderKeyAad(peerRow, "chain_key"), skPeer!.chain_key)).toEqual(peerRow.chainKey);

    // Second run: nothing left to do.
    expect(await migrateRecordsToSealed(fake.asDb(), cipher)).toEqual({ sessions: 0, senderKeys: 0 });
  });

  it("does not overwrite a row that a concurrent save changed meanwhile", async () => {
    const cipher = new RecordCipher(keySource().get);
    const fake = new FakeRecordDb();
    const peer = crypto.randomUUID();
    fake.sessions.push({ peer_device_id: peer, session_blob: new TextEncoder().encode('{"old":1}') });
    const newer = await cipher.seal(RECORD_PURPOSE_SESSION, sessionAad(peer), new TextEncoder().encode('{"new":2}'));
    fake.beforeUpdate = () => {
      fake.sessions[0]!.session_blob = newer;
    };
    await migrateRecordsToSealed(fake.asDb(), cipher);
    expect(fake.sessions[0]!.session_blob).toBe(newer);
  });

  it("fails without touching rows when the identity key is unavailable", async () => {
    const ks = keySource();
    ks.lose();
    const fake = new FakeRecordDb();
    const blob = new TextEncoder().encode('{"legacy":true}');
    fake.sessions.push({ peer_device_id: crypto.randomUUID(), session_blob: blob });
    await expect(migrateRecordsToSealed(fake.asDb(), new RecordCipher(ks.get))).rejects.toBeInstanceOf(RecordUnavailableError);
    expect(fake.sessions[0]!.session_blob).toBe(blob);
  });
});
