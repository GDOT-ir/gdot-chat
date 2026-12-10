/**
 * GC-17: the identity private key must survive registration / linking, an app lock (in-memory
 * cache wiped) and a fresh store instance — against a real SQLite engine (system sqlite3 CLI), so
 * `UPDATE … WHERE id = 1` reports the real number of changed rows (the memory twins cannot show
 * the bug). Every test owns a fresh temp database, fresh simulated hardware, a fresh fake identity
 * server and fresh accounts.
 */
import { execFileSync } from "node:child_process";

import * as SecureStore from "expo-secure-store";
import { __resetBiometricStub, __setBiometricStub, SecurityLevel } from "expo-local-authentication";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { registerUser } from "@/lib/auth/registration";
import { bytesToText, textToBytes } from "@/lib/crypto/encoding";
import { ensureSignalInitialized } from "@/lib/crypto/init-signal";
import { LibSignalAdapter } from "@/lib/crypto/libsignal-adapter";
import { protocolAddressId } from "@/lib/crypto/signal-address";
import {
  createSendingSenderKeyState,
  decryptSenderKey,
  encryptSenderKey,
  parseDistribution,
  serializeDistribution,
  stateFromDistribution,
  toDistribution,
  type SenderKeyState,
} from "@/lib/crypto/sender-keys";
import { CryptoKeyStore, IdentityKeyNotSavedError } from "@/lib/db/crypto-key-store";
import type { IDatabase, SqlParams } from "@/lib/db/database-types";
import { DbLockedError } from "@/lib/db/db-errors";
import { IdentityStore } from "@/lib/db/identity-store";
import { KekManager } from "@/lib/db/kek-manager";
import { MigrationRunner } from "@/lib/db/migration-runner";
import { SenderKeyStore } from "@/lib/db/sender-key-store";
import { SessionStore } from "@/lib/db/session-store";
import { approveLinkPending, completeLink, inspectLink, pollLink, startLink } from "@/lib/identity/device-linking";
import { DeviceListStore } from "@/lib/identity/device-list-store";
import { HardwareKeys } from "@/lib/identity/hardware-keys";
import { HardwareWrappedCryptoKeyStore, IdentityKeyProtector } from "@/lib/identity/identity-key-protector";
import { checkLocalIdentityHealth } from "@/lib/identity/local-identity-health";
import { OwnIdentityStore } from "@/lib/identity/own-identity-store";
import { HardwareWrappedSenderKeyStore, HardwareWrappedSessionStore, RecordCipher } from "@/lib/identity/record-protection";
import { generateRecoveryEntropy } from "@/lib/identity/recovery-code";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import { serializeMediaPayload, serializeTextPayload, type MediaPayload } from "@/lib/protocol/payload";
import { MemoryAuthStore } from "@/lib/session/memory-auth-store";
import { FakeIdentityServer } from "@/lib/test/fake-identity-server";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";
import { TEST_LOGIN_ORIGIN } from "@/lib/test/identity-fixtures";
import { registered } from "@/lib/test/link-fixtures";
import { buildSignalUser, type SignalUser } from "@/lib/test/signal-user";
import { SqliteCliDatabase } from "@/lib/test/sqlite-cli-database";

const hasSqlite = (() => {
  try {
    execFileSync("sqlite3", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

/**
 * A real-SQLite IDatabase that behaves like SqlCipherDatabase for these flows: open() runs the
 * migrations, deleteDatabase() drops the file (a fresh one appears on the next open).
 */
class MigratingSqliteDb implements IDatabase {
  private inner = new SqliteCliDatabase();
  private readonly all: SqliteCliDatabase[] = [this.inner];
  async open(passphrase: string): Promise<void> {
    await this.inner.open();
    void passphrase;
    await new MigrationRunner().runMigrations(this.inner);
  }
  close() {
    return this.inner.close();
  }
  isOpen() {
    return this.inner.isOpen();
  }
  async deleteDatabase(): Promise<void> {
    await this.inner.deleteDatabase();
    this.inner = new SqliteCliDatabase();
    this.all.push(this.inner);
  }
  run(sql: string, params?: SqlParams) {
    return this.inner.run(sql, params);
  }
  getFirst<T>(sql: string, params?: SqlParams) {
    return this.inner.getFirst<T>(sql, params);
  }
  getAll<T>(sql: string, params?: SqlParams) {
    return this.inner.getAll<T>(sql, params);
  }
  withTransaction<T>(fn: () => Promise<T>) {
    return this.inner.withTransaction(fn);
  }
  async dispose() {
    for (const d of this.all) await d.deleteDatabase();
  }
}

const dbs: MigratingSqliteDb[] = [];
async function freshDb(): Promise<MigratingSqliteDb> {
  const db = new MigratingSqliteDb();
  dbs.push(db);
  await db.open("unused");
  return db;
}

function newHardwareKeys() {
  return new HardwareKeys({
    native: new MemoryNativeKeyBackend("STRONGBOX"),
    software: new SoftwareKeyBackend(new MemorySecretStorage()),
  });
}

/** What the app builds per unlock: SQL stores over the same DB, identity key hardware-wrapped. */
function storesOver(db: IDatabase, hardwareKeys: HardwareKeys) {
  const identityStore = new IdentityStore(db);
  const cryptoKeyStore = new HardwareWrappedCryptoKeyStore(new CryptoKeyStore(db), new IdentityKeyProtector(hardwareKeys));
  const cipher = new RecordCipher(() => cryptoKeyStore.getIdentityPrivateKey());
  const sessionStore = new HardwareWrappedSessionStore(new SessionStore(db), cipher);
  const senderKeyStore = new HardwareWrappedSenderKeyStore(new SenderKeyStore(db), cipher);
  const engine = new LibSignalAdapter(identityStore, cryptoKeyStore, sessionStore);
  return { identityStore, cryptoKeyStore, sessionStore, senderKeyStore, engine };
}

const uname = (l: string) => `${l}_${crypto.randomUUID().slice(0, 8)}`;
const rnd = (n: number) => crypto.getRandomValues(new Uint8Array(n));

function voicePayload(): MediaPayload {
  return {
    v: 1,
    t: "media",
    kind: "voice",
    attachmentId: crypto.randomUUID(),
    algorithm: "A256GCM-CHUNKED-V1",
    size: 4096,
    chunkSize: 4096,
    chunkCount: 1,
    mimeType: "audio/m4a",
    key: Buffer.from(rnd(32)).toString("base64url"),
    noncePrefix: Buffer.from(rnd(8)).toString("base64url"),
    clientMessageId: crypto.randomUUID(),
  } as MediaPayload;
}

/**
 * After the lock: 1:1 text + voice to a real libsignal peer (decrypts only if the stored private
 * key matches the registered public key), then a group (Sender Keys) text + voice whose own key
 * is sealed at rest with the identity key — the two paths that failed with "no identity key".
 */
async function sendTextAndVoice(
  me: ReturnType<typeof storesOver>,
  ids: { userId: string; deviceId: string },
  ownSenderKey: { groupId: string },
  peer: SignalUser,
) {
  await me.engine.ensureSession(peer.addr, peer.bundle());
  const myAddr = protocolAddressId(ids.userId, ids.deviceId);
  const text = serializeTextPayload(`hello ${crypto.randomUUID()}`, crypto.randomUUID());
  const voice = serializeMediaPayload(voicePayload());
  for (const plaintext of [text, voice]) {
    const wire = await me.engine.encrypt(peer.addr, plaintext);
    expect(await peer.engine.decrypt(myAddr, wire.ciphertext, wire.messageType)).toBe(plaintext);
  }

  const own = await me.senderKeyStore.getOwn(ownSenderKey.groupId, ids.userId, ids.deviceId);
  expect(own).not.toBeNull();
  // The member got our distribution over the 1:1 session.
  const distWire = await me.engine.encrypt(peer.addr, serializeDistribution(toDistribution(ownSenderKey.groupId, ids.userId, ids.deviceId, own!)));
  const dist = parseDistribution(await peer.engine.decrypt(myAddr, distWire.ciphertext, distWire.messageType));
  let receiver = stateFromDistribution(dist!);
  let sender: SenderKeyState = own!;
  for (const plaintext of [`group ${crypto.randomUUID()}`, serializeMediaPayload(voicePayload())]) {
    const { wire, nextState } = await encryptSenderKey(sender, textToBytes(plaintext));
    sender = nextState;
    await me.senderKeyStore.upsert({ ...own!, ...nextState, updatedAt: Date.now() });
    const out = await decryptSenderKey(receiver, wire);
    receiver = out.nextState ?? receiver;
    expect(bytesToText(out.plaintext)).toBe(plaintext);
  }
}

async function seedOwnSenderKey(me: ReturnType<typeof storesOver>, ids: { userId: string; deviceId: string }) {
  const groupId = crypto.randomUUID();
  const state = await createSendingSenderKeyState();
  await me.senderKeyStore.upsert({ ...state, groupId, senderUserId: ids.userId, senderDeviceId: ids.deviceId, isOwn: true, updatedAt: Date.now() });
  return { groupId };
}

beforeEach(async () => {
  await ensureSignalInitialized();
  (SecureStore as { __resetSecureStoreStub?: () => void }).__resetSecureStoreStub?.();
  __resetBiometricStub();
  (SecureStore as { __setCanUseBiometricAuthentication?: (v: boolean) => void }).__setCanUseBiometricAuthentication?.(false);
  __setBiometricStub({ enrolled: false, level: SecurityLevel.NONE });
});

afterEach(async () => {
  for (const db of dbs.splice(0)) await db.dispose();
});

describe.skipIf(!hasSqlite)("GC-17 CryptoKeyStore / IdentityStore on real SQLite", () => {
  const identity = () => ({
    userId: crypto.randomUUID(),
    deviceId: crypto.randomUUID(),
    username: uname("u"),
    registrationId: 1 + Math.floor(Math.random() * 16000),
    identityKeyPublic: new Uint8Array([0x05, ...rnd(32)]),
  });

  it("saveIdentityPrivateKey throws when no local_identity row exists, and stores nothing", async () => {
    const db = await freshDb();
    const keys = new CryptoKeyStore(db);
    await expect(keys.saveIdentityPrivateKey(rnd(32))).rejects.toBeInstanceOf(IdentityKeyNotSavedError);
    await expect(keys.saveIdentityPrivateKey(rnd(32))).rejects.toMatchObject({ code: "IDENTITY_KEY_NOT_SAVED", changes: 0 });
    expect(await keys.getIdentityPrivateKey()).toBeNull();
    expect(await db.getFirst<{ c: number }>("SELECT count(*) AS c FROM local_identity")).toEqual({ c: 0 });
  });

  it("the hardware-wrapped store propagates the failure and does not cache an unsaved key", async () => {
    const db = await freshDb();
    const wrapped = new HardwareWrappedCryptoKeyStore(new CryptoKeyStore(db), new IdentityKeyProtector(newHardwareKeys()));
    await expect(wrapped.saveIdentityPrivateKey(rnd(32))).rejects.toBeInstanceOf(IdentityKeyNotSavedError);
    expect(await wrapped.getIdentityPrivateKey()).toBeNull();
  });

  it("saves into an existing row (exactly one row changed)", async () => {
    const db = await freshDb();
    await new IdentityStore(db).saveLocalIdentity(identity());
    const key = rnd(32);
    await new CryptoKeyStore(db).saveIdentityPrivateKey(key);
    expect(await new CryptoKeyStore(db).getIdentityPrivateKey()).toEqual(key);
  });

  it("saveLocalIdentity again (upsert) keeps identity_key_private and updates the other columns", async () => {
    const db = await freshDb();
    const ids = new IdentityStore(db);
    const first = identity();
    await ids.saveLocalIdentity(first);
    const key = rnd(32);
    await new CryptoKeyStore(db).saveIdentityPrivateKey(key);

    const second = { ...identity(), userId: first.userId };
    await ids.saveLocalIdentity(second);

    expect(await new CryptoKeyStore(db).getIdentityPrivateKey()).toEqual(key);
    const back = await new IdentityStore(db).getLocalIdentity();
    expect(back).toMatchObject({ userId: second.userId, deviceId: second.deviceId, username: second.username, registrationId: second.registrationId });
    expect(back!.identityKeyPublic).toEqual(second.identityKeyPublic);
    expect(await db.getFirst<{ c: number }>("SELECT count(*) AS c FROM local_identity")).toEqual({ c: 1 });
  });
});

describe.skipIf(!hasSqlite)("GC-17 identity key survives registration / linking → lock → fresh stores", () => {
  it("registerUser (persistNewAccount): key persisted; after lock + fresh store instances 1:1 and group text + voice send", async () => {
    const server = new FakeIdentityServer();
    const db = await freshDb();
    await db.close(); // registration opens it like the app does
    const hardwareKeys = newHardwareKeys();
    const phone = storesOver(db, hardwareKeys);
    const auth = await registerUser({
      username: uname("reg"),
      recoveryEntropy: generateRecoveryEntropy(),
      deviceName: "Phone",
      authApi: server.authApi,
      accountsApi: server.accountsApi,
      crypto: phone.engine,
      hardwareKeys,
      authStore: new MemoryAuthStore(),
      kekManager: new KekManager(),
      db,
      identityStore: phone.identityStore,
      cryptoKeyStore: phone.cryptoKeyStore,
      ownIdentityStore: new OwnIdentityStore(db),
      deviceListStore: new DeviceListStore(db),
      loginOrigin: server.origin,
      appPin: `pin-${crypto.randomUUID().slice(0, 8)}!!`,
    });
    const ids = { userId: auth.userId, deviceId: auth.deviceId };

    const raw = await new CryptoKeyStore(db).getIdentityPrivateKey();
    expect(raw).not.toBeNull();
    expect(raw!.length).toBeGreaterThan(32); // stored hardware-wrapped, never as the raw 32 bytes
    const groupKey = await seedOwnSenderKey(phone, ids);

    // Lock: the plaintext cache is wiped; the next unlock builds everything again.
    phone.cryptoKeyStore.forgetCachedIdentityKey();
    const afterUnlock = storesOver(db, hardwareKeys);
    expect(await checkLocalIdentityHealth(afterUnlock)).toBe("ok");
    await sendTextAndVoice(afterUnlock, ids, groupKey, await buildSignalUser("peer"));
  }, 60_000);

  it("device linking (completeLink): key persisted; after lock + fresh store instances 1:1 and group text + voice send", async () => {
    const server = new FakeIdentityServer();
    const approver = await registered(server, "owner");
    const db = await freshDb();
    const hardwareKeys = newHardwareKeys();
    const phone = storesOver(db, hardwareKeys);
    const started = await startLink({ linkApi: server.linkSessionsApi, engine: phone.engine, hardwareKeys, deviceName: "Pixel", otkCount: 5 });
    await approveLinkPending(approver.approver, await inspectLink(server.linkSessionsApi, started.qr));
    const outcome = await pollLink(server.linkSessionsApi, started);
    if (outcome.status !== "approved") throw new Error(`not approved: ${outcome.status}`);
    const done = await completeLink({
      started,
      outcome,
      authApi: server.authApi,
      accountsApi: server.accountsApi,
      setTokens: async () => undefined,
      hardwareKeys,
      identityStore: phone.identityStore,
      cryptoKeyStore: phone.cryptoKeyStore,
      ownIdentityStore: new OwnIdentityStore(db),
      deviceListStore: new DeviceListStore(db),
      loginOrigin: TEST_LOGIN_ORIGIN,
    });
    const local = await phone.identityStore.getLocalIdentity();
    expect(local).not.toBeNull();
    const ids = { userId: local!.userId, deviceId: local!.deviceId };
    expect(done).toBeTruthy();
    expect(await new CryptoKeyStore(db).getIdentityPrivateKey()).not.toBeNull();
    const groupKey = await seedOwnSenderKey(phone, ids);

    phone.cryptoKeyStore.forgetCachedIdentityKey();
    const afterUnlock = storesOver(db, hardwareKeys);
    expect(await checkLocalIdentityHealth(afterUnlock)).toBe("ok");
    await sendTextAndVoice(afterUnlock, ids, groupKey, await buildSignalUser("peer"));
  }, 60_000);

  it("regression shape: a key saved before its row is refused loudly instead of vanishing at the next lock", async () => {
    const db = await freshDb();
    const phone = storesOver(db, newHardwareKeys());
    const pair = await phone.engine.generateIdentityKeyPair();
    await expect(phone.cryptoKeyStore.saveIdentityPrivateKey(pair.privateKey)).rejects.toBeInstanceOf(IdentityKeyNotSavedError);
  });
});

describe.skipIf(!hasSqlite)("GC-17 unlock self-check (checkLocalIdentityHealth)", () => {
  const saveRow = (db: IDatabase) =>
    new IdentityStore(db).saveLocalIdentity({
      userId: crypto.randomUUID(),
      deviceId: crypto.randomUUID(),
      username: uname("h"),
      registrationId: 7,
      identityKeyPublic: new Uint8Array([0x05, ...rnd(32)]),
    });

  it("not registered: no identity row", async () => {
    const db = await freshDb();
    expect(await checkLocalIdentityHealth(storesOver(db, newHardwareKeys()))).toBe("not-registered");
  });

  it("key-missing: the identity row exists but identity_key_private is NULL (the GC-17 phones)", async () => {
    const db = await freshDb();
    await saveRow(db);
    expect(await checkLocalIdentityHealth(storesOver(db, newHardwareKeys()))).toBe("key-missing");
  });

  it("key-missing also for an empty blob", async () => {
    const db = await freshDb();
    await saveRow(db);
    await db.run("UPDATE local_identity SET identity_key_private = ? WHERE id = 1", [new Uint8Array(0)]);
    expect(await checkLocalIdentityHealth(storesOver(db, newHardwareKeys()))).toBe("key-missing");
  });

  it("key-unreadable: wrapped by a hardware key this phone does not have", async () => {
    const db = await freshDb();
    await saveRow(db);
    await storesOver(db, newHardwareKeys()).cryptoKeyStore.saveIdentityPrivateKey(rnd(32));
    expect(await checkLocalIdentityHealth(storesOver(db, newHardwareKeys()))).toBe("key-unreadable");
  });

  it("ok: row + key readable with this phone's hardware key", async () => {
    const db = await freshDb();
    await saveRow(db);
    const hk = newHardwareKeys();
    await storesOver(db, hk).cryptoKeyStore.saveIdentityPrivateKey(rnd(32));
    expect(await checkLocalIdentityHealth(storesOver(db, hk))).toBe("ok");
  });

  it("a locked DB is rethrown (says nothing about the key)", async () => {
    await expect(
      checkLocalIdentityHealth({
        identityStore: { getLocalIdentity: async () => Promise.reject(new DbLockedError()) },
        cryptoKeyStore: { getIdentityPrivateKey: async () => null },
      }),
    ).rejects.toBeInstanceOf(DbLockedError);
  });
});
