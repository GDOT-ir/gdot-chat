import type { PreKeyBundleDto } from "@/lib/api/api-types";
import type { ICryptoKeyStore, StoredKyberPreKey } from "@/lib/db/crypto-key-store";
import type { IIdentityStore } from "@/lib/db/identity-store";
import type { ILibSignalSenderKeyStore } from "@/lib/db/libsignal-sender-key-store";
import type { ISessionStore } from "@/lib/db/session-store";

import type {
  CiphertextResult,
  GeneratePreKeysOptions,
  IdentityKeyPair,
  PreKey,
  RegistrationKeyBundle,
  SessionRecord,
  SignedPreKey,
} from "./types";
import { LibSignalEngine } from "./libsignal-engine";
import type { SignalCryptoProvider } from "./signal-crypto-provider";
import type { SqlSignalCryptoStores } from "./sql-signal-crypto-stores";
import { bytesToBase64 } from "./encoding";

export interface ICryptoEngine {
  generateIdentityKeyPair(): Promise<IdentityKeyPair>;
  generateRegistrationId(): Promise<number>;
  generateSignedPreKey(
    identity: IdentityKeyPair,
    keyId: number,
  ): Promise<SignedPreKey>;
  generatePreKeys(
    startId: number,
    count: number,
    opts?: GeneratePreKeysOptions,
  ): Promise<PreKey[]>;
  generateKyberPreKey?(
    identity: IdentityKeyPair,
    keyId: number,
    isLastResort?: boolean,
  ): Promise<StoredKyberPreKey>;
  generateRegistrationKeyBundle?(oneTimeCount: number, signal?: AbortSignal): Promise<RegistrationKeyBundle>;
  encrypt(
    peerAddressId: string,
    plaintext: string,
  ): Promise<CiphertextResult>;
  decrypt(
    peerAddressId: string,
    ciphertext: Uint8Array,
    type: 2 | 3,
  ): Promise<string>;
  ensureSession(peerAddressId: string, bundle: PreKeyBundleDto): Promise<void>;
  hasSession(peerAddressId: string): Promise<boolean>;
  computeSafetyNumber(
    localPublic: Uint8Array,
    remotePublic: Uint8Array,
    localUserId: string,
    remoteUserId: string,
  ): Promise<string>;
  clearCache?(): void;
}

/** Official Rust libsignal (0.109.3) adapter for 1:1 PQXDH + Double Ratchet, Group Sender Keys & Sealed Sender. */
export class LibSignalAdapter implements ICryptoEngine {
  private readonly engine: LibSignalEngine;

  constructor(
    identityStore: IIdentityStore,
    cryptoKeyStore: ICryptoKeyStore,
    sessionStore: ISessionStore,
    opts?: {
      provider?: SignalCryptoProvider;
      senderKeyStore?: ILibSignalSenderKeyStore;
    },
  ) {
    this.engine = new LibSignalEngine(
      identityStore,
      cryptoKeyStore,
      sessionStore,
      opts,
    );
  }

  get provider(): SignalCryptoProvider {
    return this.engine.provider;
  }

  get stores(): SqlSignalCryptoStores {
    return this.engine.stores;
  }

  clearCache(): void {
    this.engine.clearCache();
  }

  generateIdentityKeyPair(): Promise<IdentityKeyPair> {
    return this.engine.generateIdentityKeyPair();
  }

  generateRegistrationId(): Promise<number> {
    return this.engine.generateRegistrationId();
  }

  generateSignedPreKey(
    identity: IdentityKeyPair,
    keyId: number,
  ): Promise<SignedPreKey> {
    return this.engine.generateSignedPreKey(identity, keyId);
  }

  generatePreKeys(
    startId: number,
    count: number,
    opts?: GeneratePreKeysOptions,
  ): Promise<PreKey[]> {
    return this.engine.generatePreKeys(startId, count, opts);
  }

  generateKyberPreKey(
    identity: IdentityKeyPair,
    keyId: number,
    isLastResort = false,
  ): Promise<StoredKyberPreKey> {
    return this.engine.generateKyberPreKey(identity, keyId, isLastResort);
  }

  generateRegistrationKeyBundle(oneTimeCount: number, signal?: AbortSignal): Promise<RegistrationKeyBundle> {
    return this.engine.generateRegistrationKeyBundle(oneTimeCount, signal);
  }

  hasSession(peerAddressId: string): Promise<boolean> {
    return this.engine.hasSession(peerAddressId);
  }

  async ensureSession(
    peerAddressId: string,
    bundle: PreKeyBundleDto,
  ): Promise<void> {
    return this.engine.ensureSession(peerAddressId, bundle);
  }

  async encrypt(
    peerAddressId: string,
    plaintext: string,
  ): Promise<CiphertextResult> {
    const result = await this.engine.encrypt(peerAddressId, plaintext);
    return {
      ciphertext: result.ciphertext,
      messageType: result.messageType,
      updatedSession: new Uint8Array(0),
    };
  }

  async decrypt(
    peerAddressId: string,
    ciphertext: Uint8Array,
    type: 2 | 3,
  ): Promise<string> {
    return this.engine.decrypt(peerAddressId, type, ciphertext);
  }

  computeSafetyNumber(
    localPublic: Uint8Array,
    remotePublic: Uint8Array,
    localUserId: string,
    remoteUserId: string,
  ): Promise<string> {
    return this.engine.computeSafetyNumber(
      localPublic,
      remotePublic,
      localUserId,
      remoteUserId,
    );
  }

  /** @deprecated Session blobs managed by SqlSignalCryptoStores */
  async serializeSession(record: SessionRecord): Promise<Uint8Array> {
    return record.serialized;
  }

  async deserializeSession(
    bytes: Uint8Array,
    peerDeviceId: string,
  ): Promise<SessionRecord> {
    return { peerDeviceId, serialized: bytes };
  }
}

export function ciphertextToBase64(ciphertext: Uint8Array): string {
  return bytesToBase64(ciphertext);
}
