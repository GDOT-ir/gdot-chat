import { describe, expect, it } from "vitest";

import { getSignalCryptoProvider } from "@/lib/crypto/resolve-signal-provider";
import { SqlSignalCryptoStores } from "@/lib/crypto/sql-signal-crypto-stores";
import { CryptoKeyStore } from "@/lib/db/crypto-key-store";
import { IdentityStore } from "@/lib/db/identity-store";
import { LibSignalSenderKeyStore } from "@/lib/db/libsignal-sender-key-store";
import { MigrationRunner } from "@/lib/db/migration-runner";
import { SessionStore } from "@/lib/db/session-store";
import { HardwareKeys } from "@/lib/identity/hardware-keys";
import { HardwareWrappedCryptoKeyStore, IdentityKeyProtector } from "@/lib/identity/identity-key-protector";
import {
  HardwareWrappedLibSignalSenderKeyStore,
  HardwareWrappedSessionStore,
  RecordCipher,
} from "@/lib/identity/record-protection";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";
import { SqliteCliDatabase } from "@/lib/test/sqlite-cli-database";

async function createIsolatedStores() {
  const db = new SqliteCliDatabase();
  await db.open();
  await new MigrationRunner().runMigrations(db);

  const identityStore = new IdentityStore(db);
  const rawCryptoKeys = new CryptoKeyStore(db);
  const rawSessions = new SessionStore(db);
  const rawSenderKeys = new LibSignalSenderKeyStore(db);

  const hwKeys = new HardwareKeys({
    native: new MemoryNativeKeyBackend("STRONGBOX"),
    software: new SoftwareKeyBackend(new MemorySecretStorage()),
  });
  const protector = new IdentityKeyProtector(hwKeys);
  const cryptoKeyStore = new HardwareWrappedCryptoKeyStore(rawCryptoKeys, protector);

  const provider = getSignalCryptoProvider();
  const idKp = await provider.generateIdentityKeyPair();
  await identityStore.saveLocalIdentity({
    userId: "user-local",
    username: "local-user",
    deviceId: "dev-local",
    registrationId: 1234,
    identityKeyPublic: idKp.publicKey,
    createdAt: Date.now(),
  });
  await cryptoKeyStore.saveIdentityPrivateKey(idKp.privateKey);

  const cipher = new RecordCipher(() => cryptoKeyStore.getIdentityPrivateKey());
  const sessionStore = new HardwareWrappedSessionStore(rawSessions, cipher);
  const senderKeyStore = new HardwareWrappedLibSignalSenderKeyStore(rawSenderKeys, cipher);
  const sqlStores = new SqlSignalCryptoStores(
    identityStore,
    cryptoKeyStore,
    sessionStore,
    provider,
    senderKeyStore,
  );

  return {
    db,
    provider,
    identityStore,
    rawCryptoKeys,
    cryptoKeyStore,
    rawSessions,
    sessionStore,
    rawSenderKeys,
    senderKeyStore,
    sqlStores,
  };
}

describe("SQLCipher & HardwareWrapped Signal store list* methods", () => {
  it("lists and unseals sessions, sender keys, remote identities, prekeys, signed prekeys, and kyber prekeys", async () => {
    const {
      db,
      provider,
      identityStore,
      rawCryptoKeys,
      cryptoKeyStore,
      rawSessions,
      sessionStore,
      rawSenderKeys,
      senderKeyStore,
      sqlStores,
    } = await createIsolatedStores();

    try {
      // 1) Sessions: sealed at rest in raw table, unsealed by HardwareWrappedSessionStore.listAll & SqlSignalCryptoStores.session.listSessions
      const sessBytes = new Uint8Array([10, 20, 30, 40]);
      await sqlStores.session.saveSession({ name: "peer-dev-1", deviceId: 1 }, sessBytes);
      const rawSessionRows = await rawSessions.listAll();
      expect(rawSessionRows).toHaveLength(1);
      expect(RecordCipher.isSealed(rawSessionRows[0]!.serialized)).toBe(true);

      const hwSessionRows = await sessionStore.listAll();
      expect(hwSessionRows).toHaveLength(1);
      expect(hwSessionRows[0]!.peerDeviceId).toBe("peer-dev-1.1");
      expect(hwSessionRows[0]!.serialized).toEqual(sessBytes);

      const listedSessions = await sqlStores.session.listSessions!();
      expect(listedSessions).toEqual([
        { address: { name: "peer-dev-1", deviceId: 1 }, record: sessBytes },
      ]);

      // 2) LibSignal sender keys: sealed at rest in raw table, unsealed by HardwareWrappedLibSignalSenderKeyStore.listSenderKeys & SqlSignalCryptoStores.senderKey.listSenderKeys
      const skBytes = new Uint8Array([55, 66, 77, 88]);
      const distId = "11111111-2222-3333-4444-555555555555";
      await sqlStores.senderKey.saveSenderKey({ name: "peer-dev-2", deviceId: 1 }, distId, skBytes);
      const rawSkRows = await rawSenderKeys.listSenderKeys();
      expect(rawSkRows).toHaveLength(1);
      expect(RecordCipher.isSealed(rawSkRows[0]!.record)).toBe(true);

      const hwSkRows = await senderKeyStore.listSenderKeys();
      expect(hwSkRows).toEqual([
        { sender: { name: "peer-dev-2", deviceId: 1 }, distributionId: distId, record: skBytes },
      ]);

      const listedSk = await sqlStores.senderKey.listSenderKeys!();
      expect(listedSk).toEqual([
        { sender: { name: "peer-dev-2", deviceId: 1 }, distributionId: distId, record: skBytes },
      ]);

      // 3) Remote identities
      const remoteId = await provider.generateIdentityKeyPair();
      await sqlStores.identity.saveRemoteIdentity({ name: "peer-dev-3", deviceId: 1 }, remoteId.publicKey);
      const rawRemoteIds = await identityStore.listRemoteIdentities();
      expect(rawRemoteIds).toHaveLength(1);
      expect(rawRemoteIds[0]!.peerDeviceId).toBe("peer-dev-3");

      const listedIds = await sqlStores.identity.listRemoteIdentities!();
      expect(listedIds).toHaveLength(1);
      expect(listedIds[0]!.address).toEqual({ name: "peer-dev-3", deviceId: 1 });
      expect(listedIds[0]!.identityKey).toEqual(remoteId.publicKey);

      // 4) One-time prekeys: excludes consumed prekeys
      const kp1 = await provider.generateEcKeyPair();
      const kp2 = await provider.generateEcKeyPair();
      await cryptoKeyStore.saveOneTimePreKeys([
        { keyId: 101, publicKey: kp1.publicKey, privateKey: kp1.privateKey },
        { keyId: 102, publicKey: kp2.publicKey, privateKey: kp2.privateKey },
      ]);
      await sqlStores.preKey.removePreKey(101);
      expect((await rawCryptoKeys.listOneTimePreKeys()).map((k) => k.keyId)).toEqual([102]);
      expect((await cryptoKeyStore.listOneTimePreKeys()).map((k) => k.keyId)).toEqual([102]);
      const listedPreKeys = await sqlStores.preKey.listPreKeys!();
      expect(listedPreKeys.map((k) => k.keyId)).toEqual([102]);
      expect(listedPreKeys[0]!.record.length).toBeGreaterThan(0);

      // 5) Signed prekeys
      const spkKp = await provider.generateEcKeyPair();
      const idPriv = (await cryptoKeyStore.getIdentityPrivateKey())!;
      const sig = await provider.xeddsaSign(idPriv, spkKp.publicKey);
      await cryptoKeyStore.saveSignedPreKey({
        keyId: 201,
        publicKey: spkKp.publicKey,
        privateKey: spkKp.privateKey,
        signature: sig,
      });
      expect((await cryptoKeyStore.listSignedPreKeys()).map((k) => k.keyId)).toEqual([201]);
      const listedSpk = await sqlStores.signedPreKey.listSignedPreKeys!();
      expect(listedSpk.map((k) => k.keyId)).toEqual([201]);
      expect(listedSpk[0]!.record.length).toBeGreaterThan(0);

      // 6) Kyber prekeys: excludes used non-last-resort, retains last-resort and unused
      const k1 = await provider.createKyberPreKeyRecord(1, Date.now(), idPriv);
      const k2 = await provider.createKyberPreKeyRecord(2, Date.now(), idPriv);
      const k3 = await provider.createKyberPreKeyRecord(3, Date.now(), idPriv);
      await cryptoKeyStore.saveKyberPreKeys([
        { keyId: 1, isLastResort: true, record: k1.record, publicKey: k1.publicKey, signature: k1.signature },
        { keyId: 2, isLastResort: false, record: k2.record, publicKey: k2.publicKey, signature: k2.signature },
        { keyId: 3, isLastResort: false, record: k3.record, publicKey: k3.publicKey, signature: k3.signature },
      ]);
      await cryptoKeyStore.markKyberPreKeyUsed(2);
      const listedKyberIds = (await sqlStores.kyberPreKey.listKyberPreKeys!())
        .map((k) => k.keyId)
        .sort((a, b) => a - b);
      expect(listedKyberIds).toEqual([1, 3]);
    } finally {
      await db.close();
    }
  });
});
