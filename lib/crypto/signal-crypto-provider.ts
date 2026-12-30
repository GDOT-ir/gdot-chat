export interface SignalAddress {
  name: string;
  deviceId: number;
}

export interface SignalKeyPair {
  publicKey: Uint8Array;
  privateKey: Uint8Array;
}

export interface SignalPreKeyBundle {
  registrationId: number;
  deviceId: number;
  preKeyId?: number | null;
  preKeyPublic?: Uint8Array | null;
  signedPreKeyId: number;
  signedPreKeyPublic: Uint8Array;
  signedPreKeySignature: Uint8Array;
  identityKey: Uint8Array;
  kyberPreKeyId: number;
  kyberPreKeyPublic: Uint8Array;
  kyberPreKeySignature: Uint8Array;
}

export const SignalCiphertextType = {
  WHISPER: 2,
  PREKEY: 3,
  SENDERKEY: 7,
  PLAINTEXT: 8,
} as const;

export const SignalContentHint = {
  DEFAULT: 0,
  RESENDABLE: 1,
  IMPLICIT: 2,
} as const;

export type SignalDirection = "sending" | "receiving";

export interface SignalCiphertext {
  type: number;
  body: Uint8Array;
}

export interface SignalSafetyNumber {
  displayable: string;
  scannable: Uint8Array;
}

export interface SignalKyberPreKeyGenerated {
  keyId: number;
  timestamp: number;
  record: Uint8Array;
  publicKey: Uint8Array;
  signature: Uint8Array;
}

export interface SignalSenderCertificateInfo {
  valid: boolean;
  senderUuid: string;
  senderE164?: string | null;
  senderDeviceId: number;
  senderIdentityKey: Uint8Array;
  expiration: number;
  serverKeyId: number;
}

export interface SignalSealedSenderDecryptionResult {
  plaintext: Uint8Array;
  senderUuid: string;
  senderE164?: string | null;
  senderDeviceId: number;
  senderIdentityKey?: Uint8Array;
  ciphertextMessageType: number;
  groupId: Uint8Array | null;
}

export interface SignalSealedEncryptOptions {
  contentHint?: number;
  groupId?: Uint8Array | null;
}

export interface SignalIdentityStoreCallbacks {
  getLocalIdentityKeyPair(): Promise<SignalKeyPair>;
  getLocalRegistrationId(): Promise<number>;
  getRemoteIdentity(address: SignalAddress): Promise<Uint8Array | null>;
  saveRemoteIdentity(address: SignalAddress, identityKey: Uint8Array): Promise<boolean>;
  isTrustedIdentity(
    address: SignalAddress,
    identityKey: Uint8Array,
    direction: SignalDirection
  ): Promise<boolean>;
  listRemoteIdentities?(): Promise<{ address: SignalAddress; identityKey: Uint8Array }[]>;
}

export interface SignalSessionStoreCallbacks {
  loadSession(address: SignalAddress): Promise<Uint8Array | null>;
  saveSession(address: SignalAddress, record: Uint8Array): Promise<void>;
  deleteSession(address: SignalAddress): Promise<void>;
  listSessions?(): Promise<{ address: SignalAddress; record: Uint8Array }[]>;
}

export interface SignalPreKeyStoreCallbacks {
  loadPreKey(keyId: number): Promise<Uint8Array | null>;
  savePreKey(keyId: number, record: Uint8Array): Promise<void>;
  removePreKey(keyId: number): Promise<void>;
  listPreKeys?(): Promise<{ keyId: number; record: Uint8Array }[]>;
}

export interface SignalSignedPreKeyStoreCallbacks {
  loadSignedPreKey(keyId: number): Promise<Uint8Array | null>;
  saveSignedPreKey(keyId: number, record: Uint8Array): Promise<void>;
  listSignedPreKeys?(): Promise<{ keyId: number; record: Uint8Array }[]>;
}

export interface SignalKyberPreKeyStoreCallbacks {
  loadKyberPreKey(keyId: number): Promise<Uint8Array | null>;
  saveKyberPreKey(keyId: number, record: Uint8Array): Promise<void>;
  markKyberPreKeyUsed(
    kyberPreKeyId: number,
    signedPreKeyId: number,
    baseKey: Uint8Array
  ): Promise<void>;
  listKyberPreKeys?(): Promise<{ keyId: number; record: Uint8Array }[]>;
}

export interface SignalSenderKeyStoreCallbacks {
  loadSenderKey(sender: SignalAddress, distributionId: string): Promise<Uint8Array | null>;
  saveSenderKey(sender: SignalAddress, distributionId: string, record: Uint8Array): Promise<void>;
  listSenderKeys?(): Promise<{ sender: SignalAddress; distributionId: string; record: Uint8Array }[]>;
}

export interface SignalCryptoStores {
  identity: SignalIdentityStoreCallbacks;
  session: SignalSessionStoreCallbacks;
  preKey: SignalPreKeyStoreCallbacks;
  signedPreKey: SignalSignedPreKeyStoreCallbacks;
  kyberPreKey: SignalKyberPreKeyStoreCallbacks;
  senderKey: SignalSenderKeyStoreCallbacks;
}

export interface SignalCryptoProvider {
  readonly name: "node-libsignal" | "native-libsignal";

  // Identity, keys, XEdDSA, safety numbers
  generateIdentityKeyPair(): Promise<SignalKeyPair>;
  generateRegistrationId(): Promise<number>;
  generateEcKeyPair(): Promise<SignalKeyPair>;
  xeddsaSign(privateKey: Uint8Array, message: Uint8Array): Promise<Uint8Array>;
  xeddsaVerify(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): Promise<boolean>;
  generateSafetyNumber(params: {
    iterations: number;
    version: number;
    localIdentifier: Uint8Array;
    localIdentityKey: Uint8Array;
    remoteIdentifier: Uint8Array;
    remoteIdentityKey: Uint8Array;
  }): Promise<SignalSafetyNumber>;

  /** Optional single-call generation of all registration keys. */
  supportsRegistrationKeyBundle?(): boolean;
  generateRegistrationKeyBundle?(oneTimeCount: number, kyberCount: number): Promise<import("./types").RegistrationKeyBundle | undefined>;

  // PreKey / SignedPreKey / Kyber-1024 PreKey record creation  // PreKey / SignedPreKey / Kyber-1024 PreKey record creation
  createPreKeyRecord(keyId: number, keyPair: SignalKeyPair): Promise<Uint8Array>;
  createSignedPreKeyRecord(
    keyId: number,
    timestamp: number,
    keyPair: SignalKeyPair,
    signature: Uint8Array
  ): Promise<Uint8Array>;
  createKyberPreKeyRecord(
    keyId: number,
    timestamp: number,
    identityPrivateKey: Uint8Array
  ): Promise<SignalKyberPreKeyGenerated>;

  // 1:1 PQXDH + Double Ratchet
  hasCurrentSessionState?(record: Uint8Array): Promise<boolean>;
  processPreKeyBundle(
    stores: SignalCryptoStores,
    remoteAddress: SignalAddress,
    localAddress: SignalAddress,
    bundle: SignalPreKeyBundle
  ): Promise<void>;
  signalEncrypt(
    stores: SignalCryptoStores,
    remoteAddress: SignalAddress,
    localAddress: SignalAddress,
    plaintext: Uint8Array
  ): Promise<SignalCiphertext>;
  signalDecrypt(
    stores: SignalCryptoStores,
    remoteAddress: SignalAddress,
    localAddress: SignalAddress,
    ciphertext: SignalCiphertext
  ): Promise<Uint8Array>;

  // Group Sender Keys
  createSenderKeyDistributionMessage(
    stores: SignalCryptoStores,
    senderAddress: SignalAddress,
    distributionId: string
  ): Promise<Uint8Array>;
  processSenderKeyDistributionMessage(
    stores: SignalCryptoStores,
    senderAddress: SignalAddress,
    distributionMessage: Uint8Array
  ): Promise<void>;
  groupEncrypt(
    stores: SignalCryptoStores,
    senderAddress: SignalAddress,
    distributionId: string,
    plaintext: Uint8Array
  ): Promise<SignalCiphertext>;
  groupDecrypt(
    stores: SignalCryptoStores,
    senderAddress: SignalAddress,
    ciphertext: Uint8Array
  ): Promise<Uint8Array>;

  // Sealed Sender (libsignal ServerCertificate / SenderCertificate / SealedSession)
  validateSenderCertificate(
    certificateBytes: Uint8Array,
    trustRootPublicKey: Uint8Array,
    timestampMs: number
  ): Promise<SignalSenderCertificateInfo>;
  sealedSenderEncryptMessage(
    stores: SignalCryptoStores,
    remoteAddress: SignalAddress,
    localUuid: string,
    localDeviceId: number,
    senderCertificate: Uint8Array,
    plaintext: Uint8Array
  ): Promise<Uint8Array>;
  sealedSenderEncrypt(
    stores: SignalCryptoStores,
    remoteAddress: SignalAddress,
    localUuid: string,
    localDeviceId: number,
    senderCertificate: Uint8Array,
    innerMessage: SignalCiphertext,
    options?: SignalSealedEncryptOptions
  ): Promise<Uint8Array>;
  sealedSenderMultiRecipientEncrypt(
    stores: SignalCryptoStores,
    recipients: SignalAddress[],
    localUuid: string,
    localDeviceId: number,
    senderCertificate: Uint8Array,
    innerMessage: SignalCiphertext,
    options?: SignalSealedEncryptOptions
  ): Promise<Uint8Array>;
  sealedSenderExtractForRecipient?(
    multiRecipientBytes: Uint8Array,
    recipientUuid: string
  ): Promise<Uint8Array>;
  sealedSenderDecryptMessage(
    stores: SignalCryptoStores,
    localUuid: string,
    localDeviceId: number,
    trustRootPublicKey: Uint8Array,
    timestampMs: number,
    sealedMessage: Uint8Array
  ): Promise<SignalSealedSenderDecryptionResult>;
}

function addressKey(addr: SignalAddress): string {
  return addr.name + ":" + String(addr.deviceId);
}

function parseAddressKey(key: string): SignalAddress {
  const idx = key.lastIndexOf(":");
  return {
    name: key.slice(0, idx),
    deviceId: Number(key.slice(idx + 1)),
  };
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/**
 * In-memory implementation of SignalCryptoStores for tests and ephemeral tooling.
 */
export class InMemorySignalCryptoStores implements SignalCryptoStores {
  private readonly sessions = new Map<string, Uint8Array>();
  private readonly identities = new Map<string, Uint8Array>();
  private readonly preKeys = new Map<number, Uint8Array>();
  private readonly signedPreKeys = new Map<number, Uint8Array>();
  private readonly kyberPreKeys = new Map<number, Uint8Array>();
  private readonly senderKeys = new Map<string, Uint8Array>();

  public readonly usedKyberPreKeys: {
    kyberPreKeyId: number;
    signedPreKeyId: number;
    baseKey: Uint8Array;
  }[] = [];

  public readonly removedPreKeyIds: number[] = [];

  constructor(
    private readonly localIdentity: SignalKeyPair,
    private readonly localRegistrationId: number
  ) {}

  readonly identity: SignalIdentityStoreCallbacks = {
    getLocalIdentityKeyPair: async () => this.localIdentity,
    getLocalRegistrationId: async () => this.localRegistrationId,
    getRemoteIdentity: async (address) => this.identities.get(addressKey(address)) ?? null,
    saveRemoteIdentity: async (address, key) => {
      const k = addressKey(address);
      const prev = this.identities.get(k);
      this.identities.set(k, new Uint8Array(key));
      return prev !== undefined && !bytesEqual(prev, key);
    },
    isTrustedIdentity: async (address, key) => {
      const prev = this.identities.get(addressKey(address));
      return prev === undefined || bytesEqual(prev, key);
    },
    listRemoteIdentities: async () =>
      Array.from(this.identities.entries()).map(([k, identityKey]) => ({
        address: parseAddressKey(k),
        identityKey,
      })),
  };

  readonly session: SignalSessionStoreCallbacks = {
    loadSession: async (address) => this.sessions.get(addressKey(address)) ?? null,
    saveSession: async (address, record) => {
      this.sessions.set(addressKey(address), new Uint8Array(record));
    },
    deleteSession: async (address) => {
      this.sessions.delete(addressKey(address));
    },
    listSessions: async () =>
      Array.from(this.sessions.entries()).map(([k, record]) => ({
        address: parseAddressKey(k),
        record,
      })),
  };

  readonly preKey: SignalPreKeyStoreCallbacks = {
    loadPreKey: async (keyId) => this.preKeys.get(keyId) ?? null,
    savePreKey: async (keyId, record) => {
      this.preKeys.set(keyId, new Uint8Array(record));
    },
    removePreKey: async (keyId) => {
      this.preKeys.delete(keyId);
      this.removedPreKeyIds.push(keyId);
    },
    listPreKeys: async () =>
      Array.from(this.preKeys.entries()).map(([keyId, record]) => ({ keyId, record })),
  };

  readonly signedPreKey: SignalSignedPreKeyStoreCallbacks = {
    loadSignedPreKey: async (keyId) => this.signedPreKeys.get(keyId) ?? null,
    saveSignedPreKey: async (keyId, record) => {
      this.signedPreKeys.set(keyId, new Uint8Array(record));
    },
    listSignedPreKeys: async () =>
      Array.from(this.signedPreKeys.entries()).map(([keyId, record]) => ({ keyId, record })),
  };

  readonly kyberPreKey: SignalKyberPreKeyStoreCallbacks = {
    loadKyberPreKey: async (keyId) => this.kyberPreKeys.get(keyId) ?? null,
    saveKyberPreKey: async (keyId, record) => {
      this.kyberPreKeys.set(keyId, new Uint8Array(record));
    },
    markKyberPreKeyUsed: async (kyberPreKeyId, signedPreKeyId, baseKey) => {
      this.usedKyberPreKeys.push({
        kyberPreKeyId,
        signedPreKeyId,
        baseKey: new Uint8Array(baseKey),
      });
    },
    listKyberPreKeys: async () =>
      Array.from(this.kyberPreKeys.entries()).map(([keyId, record]) => ({ keyId, record })),
  };

  readonly senderKey: SignalSenderKeyStoreCallbacks = {
    loadSenderKey: async (sender, distributionId) =>
      this.senderKeys.get(addressKey(sender) + "|" + distributionId) ?? null,
    saveSenderKey: async (sender, distributionId, record) => {
      this.senderKeys.set(addressKey(sender) + "|" + distributionId, new Uint8Array(record));
    },
    listSenderKeys: async () =>
      Array.from(this.senderKeys.entries()).map(([k, record]) => {
        const pipe = k.lastIndexOf("|");
        return {
          sender: parseAddressKey(k.slice(0, pipe)),
          distributionId: k.slice(pipe + 1),
          record,
        };
      }),
  };
}
