export interface IdentityKeyPair {
  publicKey: Uint8Array;
  privateKey: Uint8Array;
}

export interface SignedPreKey {
  keyId: number;
  publicKey: Uint8Array;
  privateKey: Uint8Array;
  signature: Uint8Array;
}

export interface PreKey {
  keyId: number;
  publicKey: Uint8Array;
  privateKey: Uint8Array;
}

/** Fresh identity and prekeys for a new device. */
export interface RegistrationKeyBundle {
  identity: IdentityKeyPair;
  registrationId: number;
  signedPreKey: SignedPreKey;
  oneTimePreKeys: PreKey[];
  kyberPreKeys: {
    keyId: number;
    isLastResort: boolean;
    record: Uint8Array;
    publicKey: Uint8Array;
    signature: Uint8Array;
    used?: boolean;
  }[];
}

export interface SessionRecord {
  peerDeviceId: string;
  serialized: Uint8Array;
}

export interface CiphertextResult {
  ciphertext: Uint8Array;
  messageType: 2 | 3;
  updatedSession: Uint8Array;
}

export interface SendPayload {
  recipientUserId: string;
  recipientDeviceId: string;
  messageType: 2 | 3;
  ciphertextBase64: string;
}

export interface LocalIdentity {
  userId: string;
  deviceId: string;
  registrationId: number;
  identityKeyPublic: Uint8Array;
}

export interface RemoteIdentity {
  peerUserId: string;
  peerDeviceId: string;
  identityKeyPublic: Uint8Array;
  safetyNumber: string;
  verified: boolean;
  lastSeenKeyFingerprint: string;
}

/** Options for generating a batch of one-time pre-keys without freezing the UI thread. */
export type GeneratePreKeysOptions = {
  /** Yield to the event loop after every N keys (0 / unset: never yield). */
  yieldEvery?: number;
  /** Checked at every yield: returning false aborts the batch with the quiet DB_LOCKED cancel. */
  shouldContinue?: () => boolean;
};
