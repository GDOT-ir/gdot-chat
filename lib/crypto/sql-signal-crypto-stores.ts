import type { ICryptoKeyStore, StoredKyberPreKey } from "@/lib/db/crypto-key-store";
import type { IIdentityStore } from "@/lib/db/identity-store";
import {
  InMemoryLibSignalSenderKeyStore,
  type ILibSignalSenderKeyStore,
} from "@/lib/db/libsignal-sender-key-store";
import type { ISessionStore } from "@/lib/db/session-store";

import { bytesToBase64 } from "./encoding";
import { SIGNAL_ADDRESS_DEVICE_ID } from "./signal-address";
import type {
  SignalAddress,
  SignalCryptoProvider,
  SignalCryptoStores,
  SignalDirection,
  SignalIdentityStoreCallbacks,
  SignalKeyPair,
  SignalKyberPreKeyStoreCallbacks,
  SignalPreKeyStoreCallbacks,
  SignalSenderKeyStoreCallbacks,
  SignalSessionStoreCallbacks,
  SignalSignedPreKeyStoreCallbacks,
} from "./signal-crypto-provider";

function rawIdentityKey32(k: Uint8Array): Uint8Array {
  return k.length === 33 && k[0] === 0x05 ? k.subarray(1) : k;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  const x = rawIdentityKey32(a);
  const y = rawIdentityKey32(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

/**
 * Normalize a GDOT peer address ("userId:deviceId" or "deviceId") into a SignalAddress.
 * Uses deviceId (UUID) as the libsignal ProtocolAddress name with numeric deviceId = 1
 * so 1:1 sessions, Group Sender Keys, and Sealed Sender certificates share one exact keyspace
 * without multi-device collisions.
 */
export function toSignalAddress(peerAddressId: string): SignalAddress {
  const colon = peerAddressId.indexOf(":");
  const name = colon >= 0 ? peerAddressId.slice(colon + 1) : peerAddressId;
  return { name, deviceId: SIGNAL_ADDRESS_DEVICE_ID };
}

function sessionDbKey(addr: SignalAddress): string {
  return addr.name + "." + String(addr.deviceId);
}

export class SqlSignalCryptoStores implements SignalCryptoStores {
  private readonly sessionCache = new Map<string, Uint8Array | null>();
  private readonly preKeyRecordCache = new Map<number, Uint8Array>();
  private readonly signedPreKeyRecordCache = new Map<number, Uint8Array>();
  private readonly kyberRecordCache = new Map<number, StoredKyberPreKey>();
  private readonly senderKeyCache = new Map<string, Uint8Array | null>();
  private readonly remoteIdentityAliasMap = new Map<string, string>();
  readonly senderKeyBackend: ILibSignalSenderKeyStore;

  constructor(
    private readonly identityStore: IIdentityStore,
    private readonly cryptoKeyStore: ICryptoKeyStore,
    private readonly sessionStore: ISessionStore,
    private readonly provider: SignalCryptoProvider,
    senderKeyBackend?: ILibSignalSenderKeyStore,
  ) {
    this.senderKeyBackend = senderKeyBackend ?? new InMemoryLibSignalSenderKeyStore();
  }

  registerAddressAlias(peerAddressId: string): void {
    const colon = peerAddressId.indexOf(":");
    if (colon >= 0) {
      const deviceId = peerAddressId.slice(colon + 1);
      this.remoteIdentityAliasMap.set(deviceId, peerAddressId);
    }
  }

  clearCache(): void {
    this.sessionCache.clear();
    this.preKeyRecordCache.clear();
    this.signedPreKeyRecordCache.clear();
    this.kyberRecordCache.clear();
    this.senderKeyCache.clear();
  }

  private identityLookupKey(address: SignalAddress): string {
    return this.remoteIdentityAliasMap.get(address.name) ?? address.name;
  }

  readonly identity: SignalIdentityStoreCallbacks = {
    getLocalIdentityKeyPair: async (): Promise<SignalKeyPair> => {
      const local = await this.identityStore.getLocalIdentity();
      const priv = await this.cryptoKeyStore.getIdentityPrivateKey();
      if (!local || !priv) {
        throw new Error("Local identity key pair missing");
      }
      return { publicKey: local.identityKeyPublic, privateKey: priv };
    },

    getLocalRegistrationId: async (): Promise<number> => {
      const local = await this.identityStore.getLocalIdentity();
      if (!local) throw new Error("Local registration id missing");
      return local.registrationId;
    },

    getRemoteIdentity: async (address: SignalAddress): Promise<Uint8Array | null> => {
      const key = this.identityLookupKey(address);
      const existing =
        (await this.identityStore.getRemoteIdentity(key)) ??
        (key !== address.name ? await this.identityStore.getRemoteIdentity(address.name) : null);
      return existing ? existing.identityKeyPublic : null;
    },

    saveRemoteIdentity: async (address: SignalAddress, identityKey: Uint8Array): Promise<boolean> => {
      const key = this.identityLookupKey(address);
      const existing =
        (await this.identityStore.getRemoteIdentity(key)) ??
        (key !== address.name ? await this.identityStore.getRemoteIdentity(address.name) : null);
      const fingerprint = bytesToBase64(identityKey);

      if (!existing) {
        await this.identityStore.saveRemoteIdentity({
          peerUserId: key,
          peerDeviceId: key,
          identityKeyPublic: new Uint8Array(identityKey),
          safetyNumber: "",
          verified: false,
          keyChanged: false,
          lastSeenKeyFingerprint: fingerprint,
        });
        return false;
      }

      if (bytesEqual(existing.identityKeyPublic, identityKey)) {
        return false;
      }

      await this.session.deleteSession(address);
      await this.identityStore.saveRemoteIdentity({
        ...existing,
        identityKeyPublic: new Uint8Array(identityKey),
        safetyNumber: "",
        verified: false,
        keyChanged: true,
        lastSeenKeyFingerprint: fingerprint,
      });
      return true;
    },

    isTrustedIdentity: async (
      address: SignalAddress,
      identityKey: Uint8Array,
      direction: SignalDirection,
    ): Promise<boolean> => {
      const key = this.identityLookupKey(address);
      const existing =
        (await this.identityStore.getRemoteIdentity(key)) ??
        (key !== address.name ? await this.identityStore.getRemoteIdentity(address.name) : null);
      if (!existing) return true;
      if (bytesEqual(existing.identityKeyPublic, identityKey)) {
        return true;
      }
      return direction !== "sending";
    },

    listRemoteIdentities: async (): Promise<{ address: SignalAddress; identityKey: Uint8Array }[]> => {
      if (!this.identityStore.listRemoteIdentities) return [];
      const rows = await this.identityStore.listRemoteIdentities();
      return rows.map((r) => ({
        address: toSignalAddress(r.peerDeviceId),
        identityKey: new Uint8Array(r.identityKeyPublic),
      }));
    },
  };

  readonly session: SignalSessionStoreCallbacks = {
    loadSession: async (address: SignalAddress): Promise<Uint8Array | null> => {
      const k = sessionDbKey(address);
      const rec = await this.sessionStore.get(k);
      return rec ? new Uint8Array(rec.serialized) : null;
    },

    saveSession: async (address: SignalAddress, record: Uint8Array): Promise<void> => {
      const k = sessionDbKey(address);
      const copy = new Uint8Array(record);
      await this.sessionStore.save(k, { peerDeviceId: k, serialized: copy });
      this.sessionCache.set(k, copy);
    },

    deleteSession: async (address: SignalAddress): Promise<void> => {
      const k = sessionDbKey(address);
      await this.sessionStore.delete(k);
      this.sessionCache.set(k, null);
    },

    listSessions: async (): Promise<{ address: SignalAddress; record: Uint8Array }[]> => {
      if (!this.sessionStore.listAll) return [];
      const rows = await this.sessionStore.listAll();
      return rows.map((r) => {
        const dot = r.peerDeviceId.lastIndexOf('.');
        const address: SignalAddress = dot >= 0
          ? { name: r.peerDeviceId.slice(0, dot), deviceId: Number(r.peerDeviceId.slice(dot + 1)) }
          : toSignalAddress(r.peerDeviceId);
        return { address, record: new Uint8Array(r.serialized) };
      });
    },
  };

  readonly preKey: SignalPreKeyStoreCallbacks = {
    loadPreKey: async (keyId: number): Promise<Uint8Array | null> => {
      const cached = this.preKeyRecordCache.get(keyId);
      if (cached) return new Uint8Array(cached);
      const key = await this.cryptoKeyStore.getOneTimePreKey(keyId);
      if (!key) return null;
      const rec = await this.provider.createPreKeyRecord(keyId, {
        publicKey: key.publicKey,
        privateKey: key.privateKey,
      });
      this.preKeyRecordCache.set(keyId, rec);
      return new Uint8Array(rec);
    },

    savePreKey: async (keyId: number, record: Uint8Array): Promise<void> => {
      this.preKeyRecordCache.set(keyId, new Uint8Array(record));
    },

    removePreKey: async (keyId: number): Promise<void> => {
      this.preKeyRecordCache.delete(keyId);
      await this.cryptoKeyStore.removeOneTimePreKey(keyId);
    },

    listPreKeys: async (): Promise<{ keyId: number; record: Uint8Array }[]> => {
      if (!this.cryptoKeyStore.listOneTimePreKeys) return [];
      const keys = await this.cryptoKeyStore.listOneTimePreKeys();
      const out: { keyId: number; record: Uint8Array }[] = [];
      for (const k of keys) {
        const rec = await this.preKey.loadPreKey(k.keyId);
        if (rec) out.push({ keyId: k.keyId, record: rec });
      }
      return out;
    },
  };

  readonly signedPreKey: SignalSignedPreKeyStoreCallbacks = {
    loadSignedPreKey: async (keyId: number): Promise<Uint8Array | null> => {
      const cached = this.signedPreKeyRecordCache.get(keyId);
      if (cached) return new Uint8Array(cached);
      const key = await this.cryptoKeyStore.getSignedPreKey(keyId);
      if (!key) return null;
      const rec = await this.provider.createSignedPreKeyRecord(
        keyId,
        Date.now(),
        { publicKey: key.publicKey, privateKey: key.privateKey },
        key.signature,
      );
      this.signedPreKeyRecordCache.set(keyId, rec);
      return new Uint8Array(rec);
    },

    saveSignedPreKey: async (keyId: number, record: Uint8Array): Promise<void> => {
      this.signedPreKeyRecordCache.set(keyId, new Uint8Array(record));
    },

    listSignedPreKeys: async (): Promise<{ keyId: number; record: Uint8Array }[]> => {
      if (!this.cryptoKeyStore.listSignedPreKeys) return [];
      const keys = await this.cryptoKeyStore.listSignedPreKeys();
      const out: { keyId: number; record: Uint8Array }[] = [];
      for (const k of keys) {
        const rec = await this.signedPreKey.loadSignedPreKey(k.keyId);
        if (rec) out.push({ keyId: k.keyId, record: rec });
      }
      return out;
    },
  };

  readonly kyberPreKey: SignalKyberPreKeyStoreCallbacks = {
    loadKyberPreKey: async (keyId: number): Promise<Uint8Array | null> => {
      const cached = this.kyberRecordCache.get(keyId);
      if (cached) return new Uint8Array(cached.record);
      const stored = this.cryptoKeyStore.getKyberPreKey
        ? await this.cryptoKeyStore.getKyberPreKey(keyId)
        : null;
      if (!stored) return null;
      this.kyberRecordCache.set(keyId, stored);
      return new Uint8Array(stored.record);
    },

    saveKyberPreKey: async (keyId: number, record: Uint8Array): Promise<void> => {
      const prev = this.kyberRecordCache.get(keyId);
      const next: StoredKyberPreKey = {
        keyId,
        isLastResort: prev?.isLastResort ?? false,
        record: new Uint8Array(record),
        publicKey: prev?.publicKey ?? new Uint8Array(0),
        signature: prev?.signature ?? new Uint8Array(0),
      };
      this.kyberRecordCache.set(keyId, next);
      if (this.cryptoKeyStore.saveKyberPreKey) {
        await this.cryptoKeyStore.saveKyberPreKey(next);
      }
    },

    markKyberPreKeyUsed: async (kyberPreKeyId: number): Promise<void> => {
      const prev = this.kyberRecordCache.get(kyberPreKeyId);
      if (prev && !prev.isLastResort) {
        this.kyberRecordCache.delete(kyberPreKeyId);
      }
      if (this.cryptoKeyStore.markKyberPreKeyUsed) {
        await this.cryptoKeyStore.markKyberPreKeyUsed(kyberPreKeyId);
      }
    },

    listKyberPreKeys: async (): Promise<{ keyId: number; record: Uint8Array }[]> => {
      if (!this.cryptoKeyStore.listKyberPreKeys) return [];
      const keys = await this.cryptoKeyStore.listKyberPreKeys();
      return keys.map((k) => ({ keyId: k.keyId, record: new Uint8Array(k.record) }));
    },
  };

  readonly senderKey: SignalSenderKeyStoreCallbacks = {
    loadSenderKey: async (sender: SignalAddress, distributionId: string): Promise<Uint8Array | null> => {
      const rec = await this.senderKeyBackend.loadSenderKey(sender, distributionId);
      return rec ? new Uint8Array(rec) : null;
    },

    saveSenderKey: async (
      sender: SignalAddress,
      distributionId: string,
      record: Uint8Array,
    ): Promise<void> => {
      const k = sender.name + ":" + String(sender.deviceId) + "|" + distributionId;
      const copy = new Uint8Array(record);
      await this.senderKeyBackend.saveSenderKey(sender, distributionId, copy);
      this.senderKeyCache.set(k, copy);
    },

    listSenderKeys: async (): Promise<{ sender: SignalAddress; distributionId: string; record: Uint8Array }[]> => {
      if (!this.senderKeyBackend.listSenderKeys) return [];
      return this.senderKeyBackend.listSenderKeys();
    },
  };
}
