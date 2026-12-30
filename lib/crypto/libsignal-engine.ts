import { padMessagePlaintext, unpadMessagePlaintext } from "./message-padding";
import type { PreKeyBundleDto } from "@/lib/api/api-types";
import type { ICryptoKeyStore, StoredKyberPreKey } from "@/lib/db/crypto-key-store";
import type { IIdentityStore } from "@/lib/db/identity-store";
import type { ILibSignalSenderKeyStore } from "@/lib/db/libsignal-sender-key-store";
import type { ISessionStore } from "@/lib/db/session-store";
import { DbLockedError } from "@/lib/db/db-errors";

import { base64ToBytes, bytesToText, textToBytes } from "./encoding";
import { getSignalCryptoProvider } from "./resolve-signal-provider";
import { SIGNAL_ADDRESS_DEVICE_ID } from "./signal-address";
import {
  SignalCiphertextType,
  type SignalAddress,
  type SignalCryptoProvider,
  type SignalPreKeyBundle,
} from "./signal-crypto-provider";
import { SqlSignalCryptoStores, toSignalAddress } from "./sql-signal-crypto-stores";
import type {
  GeneratePreKeysOptions,
  IdentityKeyPair,
  PreKey,
  RegistrationKeyBundle,
  SignedPreKey,
} from "./types";
import { yieldToEventLoop } from "./yield-to-event-loop";
import {
  DEFAULT_KYBER_PREKEY_COUNT,
  generateRegistrationKeysIndividually,
} from "./registration-key-bundle";

const SAFETY_NUMBER_ITERATIONS = 5200;
const SAFETY_NUMBER_VERSION = 0;

function to33BytePublicKey(key: Uint8Array): Uint8Array {
  if (key.length === 33 && key[0] === 0x05) return key;
  if (key.length === 32) {
    const out = new Uint8Array(33);
    out[0] = 0x05;
    out.set(key, 1);
    return out;
  }
  return key;
}

/**
 * Official Rust libsignal (0.109.3) 1:1 PQXDH + Double Ratchet engine.
 * Runs on NativeLibSignalProvider (Android/iOS) or NodeLibSignalProvider (Node/tests).
 */
export class LibSignalEngine {
  readonly provider: SignalCryptoProvider;
  readonly stores: SqlSignalCryptoStores;
  private readonly addressLocks = new Map<string, Promise<unknown>>();

  private withAddressLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.addressLocks.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const cleanup = next.then(
      () => {
        if (this.addressLocks.get(key) === cleanup) this.addressLocks.delete(key);
      },
      () => {
        if (this.addressLocks.get(key) === cleanup) this.addressLocks.delete(key);
      },
    );
    this.addressLocks.set(key, cleanup);
    return next;
  }

  constructor(
    private readonly identityStore: IIdentityStore,
    cryptoKeyStore: ICryptoKeyStore,
    sessionStore: ISessionStore,
    opts?: {
      provider?: SignalCryptoProvider;
      senderKeyStore?: ILibSignalSenderKeyStore;
    },
  ) {
    this.provider = opts?.provider ?? getSignalCryptoProvider();
    this.stores = new SqlSignalCryptoStores(
      identityStore,
      cryptoKeyStore,
      sessionStore,
      this.provider,
      opts?.senderKeyStore,
    );
  }

  clearCache(): void {
    this.stores.clearCache();
  }

  private async localAddress(): Promise<SignalAddress> {
    const local = await this.identityStore.getLocalIdentity();
    return { name: local?.deviceId ?? "local", deviceId: SIGNAL_ADDRESS_DEVICE_ID };
  }

  async generateIdentityKeyPair(): Promise<IdentityKeyPair> {
    return this.provider.generateIdentityKeyPair();
  }

  async generateRegistrationId(): Promise<number> {
    return this.provider.generateRegistrationId();
  }

  async generateSignedPreKey(
    identity: IdentityKeyPair,
    keyId: number,
  ): Promise<SignedPreKey> {
    const kp = await this.provider.generateEcKeyPair();
    const signature = await this.provider.xeddsaSign(identity.privateKey, kp.publicKey);
    return {
      keyId,
      publicKey: kp.publicKey,
      privateKey: kp.privateKey,
      signature,
    };
  }

  async generatePreKeys(
    startId: number,
    count: number,
    opts?: GeneratePreKeysOptions,
  ): Promise<PreKey[]> {
    const yieldEvery = opts?.yieldEvery ?? 0;
    const keys: PreKey[] = [];
    for (let i = 0; i < count; i++) {
      if (yieldEvery > 0 && i > 0 && i % yieldEvery === 0) {
        await yieldToEventLoop();
        if (opts?.shouldContinue && !opts.shouldContinue()) {
          throw new DbLockedError("Pre-key generation stopped: app locked");
        }
      }
      const kp = await this.provider.generateEcKeyPair();
      keys.push({
        keyId: startId + i,
        publicKey: kp.publicKey,
        privateKey: kp.privateKey,
      });
    }
    return keys;
  }

  async generateKyberPreKey(
    identity: IdentityKeyPair,
    keyId: number,
    isLastResort = false,
  ): Promise<StoredKyberPreKey> {
    const gen = await this.provider.createKyberPreKeyRecord(keyId, Date.now(), identity.privateKey);
    return {
      keyId: gen.keyId,
      isLastResort,
      record: gen.record,
      publicKey: gen.publicKey,
      signature: gen.signature,
    };
  }

  async generateRegistrationKeyBundle(
    oneTimeCount: number,
    signal?: AbortSignal,
  ): Promise<RegistrationKeyBundle> {
    const provider = this.provider;
    if (
      typeof provider.generateRegistrationKeyBundle === "function" &&
      (typeof provider.supportsRegistrationKeyBundle !== "function" || provider.supportsRegistrationKeyBundle())
    ) {
      const bundle = await provider.generateRegistrationKeyBundle(oneTimeCount, DEFAULT_KYBER_PREKEY_COUNT);
      if (bundle) return bundle;
    }
    return generateRegistrationKeysIndividually(this, oneTimeCount, DEFAULT_KYBER_PREKEY_COUNT, signal);
  }

  private async isUsableSessionRecord(rec: Uint8Array | null): Promise<boolean> {
    if (!rec || rec.length === 0) return false;
    if (this.provider.hasCurrentSessionState) {
      return this.provider.hasCurrentSessionState(rec);
    }
    return true;
  }

  async hasSession(peerAddressId: string): Promise<boolean> {
    this.stores.registerAddressAlias(peerAddressId);
    const addr = toSignalAddress(peerAddressId);
    const rec = await this.stores.session.loadSession(addr);
    return this.isUsableSessionRecord(rec);
  }

  async ensureSession(
    peerAddressId: string,
    bundle: PreKeyBundleDto,
  ): Promise<void> {
    this.stores.registerAddressAlias(peerAddressId);
    const remote = toSignalAddress(peerAddressId);
    return this.withAddressLock(remote.name, async () => {
      const existing = await this.stores.session.loadSession(remote);
      if (await this.isUsableSessionRecord(existing)) return;
      if (!bundle.kyberPreKey) {
        throw new Error("Recipient pre-key bundle is missing Kyber-1024 prekey (requires v0.4.0)");
      }
      const local = await this.localAddress();
      const signalBundle: SignalPreKeyBundle = {
        registrationId: bundle.registrationId,
        deviceId: SIGNAL_ADDRESS_DEVICE_ID,
        preKeyId: bundle.oneTimePreKey ? bundle.oneTimePreKey.keyId : null,
        preKeyPublic: bundle.oneTimePreKey
          ? to33BytePublicKey(base64ToBytes(bundle.oneTimePreKey.publicKeyBase64))
          : null,
        signedPreKeyId: bundle.signedPreKey.keyId,
        signedPreKeyPublic: to33BytePublicKey(base64ToBytes(bundle.signedPreKey.publicKeyBase64)),
        signedPreKeySignature: base64ToBytes(bundle.signedPreKey.signatureBase64),
        identityKey: to33BytePublicKey(base64ToBytes(bundle.identityKeyPublicBase64)),
        kyberPreKeyId: bundle.kyberPreKey.keyId,
        kyberPreKeyPublic: base64ToBytes(bundle.kyberPreKey.publicKeyBase64),
        kyberPreKeySignature: base64ToBytes(bundle.kyberPreKey.signatureBase64),
      };
      await this.provider.processPreKeyBundle(this.stores, remote, local, signalBundle);
    });
  }

  async encrypt(
    peerAddressId: string,
    plaintext: string,
  ): Promise<{ ciphertext: Uint8Array; messageType: 2 | 3 }> {
    this.stores.registerAddressAlias(peerAddressId);
    const remote = toSignalAddress(peerAddressId);
    return this.withAddressLock(remote.name, async () => {
      const local = await this.localAddress();
      const res = await this.provider.signalEncrypt(
        this.stores,
        remote,
        local,
        padMessagePlaintext(textToBytes(plaintext)),
      );
      return {
        ciphertext: res.body,
        messageType: res.type === SignalCiphertextType.PREKEY ? 3 : 2,
      };
    });
  }

  async decrypt(
    peerAddressId: string,
    messageType: 2 | 3,
    ciphertext: Uint8Array,
  ): Promise<string> {
    this.stores.registerAddressAlias(peerAddressId);
    const remote = toSignalAddress(peerAddressId);
    return this.withAddressLock(remote.name, async () => {
      const local = await this.localAddress();
      const pt = await this.provider.signalDecrypt(
        this.stores,
        remote,
        local,
        {
          type: messageType === 3 ? SignalCiphertextType.PREKEY : SignalCiphertextType.WHISPER,
          body: ciphertext,
        },
      );
      return bytesToText(unpadMessagePlaintext(pt));
    });
  }

  async computeSafetyNumber(
    localPublic: Uint8Array,
    remotePublic: Uint8Array,
    localUserId: string,
    remoteUserId: string,
  ): Promise<string> {
    const res = await this.provider.generateSafetyNumber({
      iterations: SAFETY_NUMBER_ITERATIONS,
      version: SAFETY_NUMBER_VERSION,
      localIdentifier: textToBytes(localUserId),
      localIdentityKey: to33BytePublicKey(localPublic),
      remoteIdentifier: textToBytes(remoteUserId),
      remoteIdentityKey: to33BytePublicKey(remotePublic),
    });
    return res.displayable;
  }
}
