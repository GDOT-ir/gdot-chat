export interface AuthResult {
  accessToken: string;
  refreshToken: string;
  userId: string;
  deviceId: string;
  accessTokenExpiresAt: string;
  /** Narrow-scope background wake JWT (scope: notify only). */
  notifyToken?: string | null;
  notifyTokenExpiresAt?: string | null;
}

export interface NotifyTokenResult {
  notifyToken: string;
  expiresAt: string;
}

export interface UserSummaryDto {
  id: string;
  username: string;
}

export interface DeviceSummaryDto {
  deviceId: string;
  name: string;
  registrationId: number;
  /** P2-07: last app version this own device reported (X-Gdot-Client). Own devices only. */
  appVersion?: string | null;
}

export interface KyberPreKeyDto {
  keyId: number;
  publicKeyBase64: string;
  signatureBase64: string;
}

export interface UploadPreKeysRequest {
  signedPreKey: {
    keyId: number;
    publicKeyBase64: string;
    signatureBase64: string;
  };
  oneTimePreKeys: { keyId: number; publicKeyBase64: string }[];
  lastResortKyberPreKey?: KyberPreKeyDto | null;
  oneTimeKyberPreKeys?: KyberPreKeyDto[] | null;
}

export interface PreKeyBundleDto {
  userId: string;
  deviceId: string;
  registrationId: number;
  identityKeyPublicBase64: string;
  signedPreKey: {
    keyId: number;
    publicKeyBase64: string;
    signatureBase64: string;
  };
  oneTimePreKey: { keyId: number; publicKeyBase64: string } | null;
  kyberPreKey?: KyberPreKeyDto | null;
}

export interface SendMessageRequest {
  recipientUserId: string;
  recipientDeviceId: string;
  messageType: number;
  ciphertextBase64: string;
}

export interface MessageEnvelopeDto {
  id: string;
  senderDeviceId: string;
  /** Owning user of the sender device (for message requests / quarantine). */
  senderUserId: string;
  messageType: number;
  ciphertextBase64: string;
  createdAt: string;
  /** Present for Sender Keys group fan-out (messageType 4). */
  groupId?: string | null;
  /** Round 6: true for anonymous sealed-sender envelopes. */
  sealed?: boolean;
}
