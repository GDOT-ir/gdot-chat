export interface NativeAddress {
  name: string;
  deviceId: number;
}

export interface NativeStoreMutations {
  updatedSessions: Record<string, string>;
  updatedIdentities: Record<string, string>;
  removedPreKeyIds: number[];
  usedKyberPreKeys: {
    kyberPreKeyId: number;
    signedPreKeyId: number;
    baseKeyBase64: string;
  }[];
  updatedSenderKeys: Record<string, string>;
}

export interface NativeStoreSnapshot {
  localIdentityPublicKeyBase64: string;
  localIdentityPrivateKeyBase64: string;
  localRegistrationId: number;
  trustOnFirstUse?: boolean;
  sessions?: Record<string, string>;
  identities?: Record<string, string>;
  preKeys?: Record<string, string>;
  signedPreKeys?: Record<string, string>;
  kyberPreKeys?: Record<string, string>;
  senderKeys?: Record<string, string>;
}

export interface NativePreKeyBundleInput {
  registrationId: number;
  deviceId: number;
  preKeyId?: number | null;
  preKeyPublicBase64?: string | null;
  signedPreKeyId: number;
  signedPreKeyPublicBase64: string;
  signedPreKeySignatureBase64: string;
  identityKeyBase64: string;
  kyberPreKeyId: number;
  kyberPreKeyPublicBase64: string;
  kyberPreKeySignatureBase64: string;
}

export interface NativeRegistrationKeyBundle {
  identity: { publicKeyBase64: string; privateKeyBase64: string };
  registrationId: number;
  signedPreKey: { keyId: number; publicKeyBase64: string; privateKeyBase64: string; signatureBase64: string };
  oneTimePreKeys: { keyId: number; publicKeyBase64: string; privateKeyBase64: string }[];
  kyberPreKeys: {
    keyId: number;
    isLastResort: boolean;
    recordBase64: string;
    publicKeyBase64: string;
    signatureBase64: string;
  }[];
}

export interface GdotLibSignalNativeModule {
  /** Optional for older native builds and mocks; callers fall back to per-key generation. */
  generateRegistrationKeyBundle?(
    oneTimeCount: number,
    kyberCount: number,
    timestamp: number
  ): Promise<NativeRegistrationKeyBundle>;
  isAvailable(): boolean;
  generateIdentityKeyPair(): Promise<{ publicKeyBase64: string; privateKeyBase64: string }>;
  generateRegistrationId(): Promise<number>;
  generateEcKeyPair(): Promise<{ publicKeyBase64: string; privateKeyBase64: string }>;
  xeddsaSign(privateKeyBase64: string, messageBase64: string): Promise<string>;
  xeddsaVerify(publicKeyBase64: string, messageBase64: string, signatureBase64: string): Promise<boolean>;
  generateSafetyNumber(params: {
    iterations: number;
    version: number;
    localIdentifierBase64: string;
    localIdentityKeyBase64: string;
    remoteIdentifierBase64: string;
    remoteIdentityKeyBase64: string;
  }): Promise<{ displayable: string; scannableBase64: string }>;
  createPreKeyRecord(keyId: number, publicKeyBase64: string, privateKeyBase64: string): Promise<string>;
  createSignedPreKeyRecord(
    keyId: number,
    timestamp: number,
    publicKeyBase64: string,
    privateKeyBase64: string,
    signatureBase64: string
  ): Promise<string>;
  createKyberPreKeyRecord(
    keyId: number,
    timestamp: number,
    identityPrivateKeyBase64: string
  ): Promise<{ recordBase64: string; publicKeyBase64: string; signatureBase64: string }>;
  hasCurrentSessionState?(recordBase64: string): Promise<boolean>;
  processPreKeyBundle(
    params: NativeStoreSnapshot & {
      remoteAddress: NativeAddress;
      localAddress: NativeAddress;
      bundle: NativePreKeyBundleInput;
    }
  ): Promise<NativeStoreMutations>;
  signalEncrypt(
    params: NativeStoreSnapshot & {
      remoteAddress: NativeAddress;
      localAddress: NativeAddress;
      plaintextBase64: string;
    }
  ): Promise<{ type: number; bodyBase64: string; mutations: NativeStoreMutations }>;
  signalDecrypt(
    params: NativeStoreSnapshot & {
      remoteAddress: NativeAddress;
      localAddress: NativeAddress;
      bodyBase64: string;
    }
  ): Promise<{ plaintextBase64: string; mutations: NativeStoreMutations }>;
  signalDecryptPreKey(
    params: NativeStoreSnapshot & {
      remoteAddress: NativeAddress;
      localAddress: NativeAddress;
      bodyBase64: string;
    }
  ): Promise<{ plaintextBase64: string; mutations: NativeStoreMutations }>;
  createSenderKeyDistributionMessage(
    params: NativeStoreSnapshot & {
      senderAddress: NativeAddress;
      distributionId: string;
    }
  ): Promise<{ messageBase64: string; mutations: NativeStoreMutations }>;
  processSenderKeyDistributionMessage(
    params: NativeStoreSnapshot & {
      senderAddress: NativeAddress;
      messageBase64: string;
    }
  ): Promise<NativeStoreMutations>;
  groupEncrypt(
    params: NativeStoreSnapshot & {
      senderAddress: NativeAddress;
      distributionId: string;
      plaintextBase64: string;
    }
  ): Promise<{ type: number; bodyBase64: string; mutations: NativeStoreMutations }>;
  groupDecrypt(
    params: NativeStoreSnapshot & {
      senderAddress: NativeAddress;
      bodyBase64: string;
    }
  ): Promise<{ plaintextBase64: string; mutations: NativeStoreMutations }>;
  validateSenderCertificate(
    certBase64: string,
    trustRootBase64: string,
    timestampMs: number
  ): Promise<{
    valid: boolean;
    senderUuid: string;
    senderE164?: string | null;
    senderDeviceId: number;
    senderIdentityKeyBase64: string;
    expiration: number;
    serverKeyId: number;
  }>;
  sealedSenderEncryptMessage(
    params: NativeStoreSnapshot & {
      remoteAddress: NativeAddress;
      localUuid: string;
      localDeviceId: number;
      senderCertificateBase64: string;
      plaintextBase64: string;
    }
  ): Promise<{ sealedBase64: string; mutations: NativeStoreMutations }>;
  sealedSenderEncrypt(
    params: NativeStoreSnapshot & {
      remoteAddress: NativeAddress;
      localUuid: string;
      localDeviceId: number;
      senderCertificateBase64: string;
      innerType: number;
      innerBodyBase64: string;
      contentHint?: number;
      groupIdBase64?: string | null;
    }
  ): Promise<{ sealedBase64: string; mutations: NativeStoreMutations }>;
  sealedSenderMultiRecipientEncrypt(
    params: NativeStoreSnapshot & {
      recipients: NativeAddress[];
      localUuid: string;
      localDeviceId: number;
      senderCertificateBase64: string;
      innerType: number;
      innerBodyBase64: string;
      contentHint?: number;
      groupIdBase64?: string | null;
    }
  ): Promise<{ multiRecipientBase64: string; mutations: NativeStoreMutations }>;
  sealedSenderDecryptMessage(
    params: NativeStoreSnapshot & {
      localUuid: string;
      localDeviceId: number;
      trustRootBase64: string;
      timestampMs: number;
      sealedBase64: string;
    }
  ): Promise<{
    plaintextBase64: string;
    senderUuid: string;
    senderE164?: string | null;
    senderDeviceId: number;
    senderIdentityKeyBase64?: string | null;
    ciphertextMessageType: number;
    groupIdBase64: string | null;
    mutations: NativeStoreMutations;
  }>;
}

let cachedNativeModule: GdotLibSignalNativeModule | null | undefined;

export function getGdotLibSignalNativeModule(): GdotLibSignalNativeModule | null {
  if (cachedNativeModule !== undefined) return cachedNativeModule;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const core = require("expo-modules-core") as {
      requireOptionalNativeModule?: <T>(name: string) => T | null;
    };
    const mod = core.requireOptionalNativeModule?.<GdotLibSignalNativeModule>("GdotLibSignal") ?? null;
    cachedNativeModule = mod && mod.isAvailable() ? mod : null;
  } catch {
    cachedNativeModule = null;
  }
  return cachedNativeModule;
}

export default getGdotLibSignalNativeModule;
