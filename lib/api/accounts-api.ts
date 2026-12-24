import type { ApiClient } from "./api-client";

/** Signal bundle for a device that a submitted list adds (keys themselves come from the list). */
export type DeviceBundlePayload = {
  deviceId: string;
  registrationId: number;
  signedPreKey: { keyId: number; publicKeyBase64: string; signatureBase64: string };
  oneTimePreKeys: { keyId: number; publicKeyBase64: string }[];
  kyberPreKeys?: { keyId: number; publicKeyBase64: string; signatureBase64: string; isLastResort: boolean }[];
};

export type CreateAccountResult = {
  userId: string;
  deviceId: string;
  deviceListVersion: number;
  listHashBase64: string;
};

export type SubmitDeviceListResult = { userId: string; version: number; listHashBase64: string };

/** reason: null when available, "taken" or "invalid". A pre-check, not a reservation. */
export type UsernameAvailability = { username: string; available: boolean; reason: "taken" | "invalid" | null };

export type StoredDeviceListDto = {
  version: number;
  listHashBase64: string;
  signedDeviceListBase64: string;
  issuedAt: number;
};

/** Anonymous recovery lookup: the account a master identity key belongs to and its latest list. */
export type RecoveryLookupDto = {
  userId: string;
  username: string;
  version: number;
  signedDeviceListBase64: string;
};

/** SEC-22 / SEC-24: signed request body for DELETE /v1/accounts/me. */
export type DeleteAccountRequest = {
  confirmUsername: string;
  challengeId: string;
  nonceBase64: string;
  identitySignatureBase64: string;
  dskSignatureBase64: string;
};

/** SEC-22: response from DELETE /v1/accounts/me. */
export type DeleteAccountResponse = {
  deleted: boolean;
  deletedAtUtc: string;
};

/** SEC-22: server-side GDPR export DTO from GET /v1/accounts/me/export (no secrets or hashes). */
export type AccountExportAccountDto = {
  userId: string;
  username: string;
  createdAtUtc: string;
  currentDeviceListVersion: number;
  hasMasterIdentityKey: boolean;
  hasUserSigningKey: boolean;
};

export type AccountExportDeviceDto = {
  deviceId: string;
  name: string;
  registrationId: number;
  identityKeyPublicBase64: string;
  dskPublicBase64: string | null;
  hardwareLevel: string | null;
  state: string;
  activatesAtUtc: string | null;
  addedInVersion: number | null;
  createdAtUtc: string;
  lastSeenAtUtc: string;
  sealedSenderSupported: boolean;
  allowUnidentifiedFromAnyone: boolean;
  hasDeliveryAccessKey: boolean;
  hasPushToken: boolean;
  pushPlatform: string | null;
  pushTokenUpdatedAtUtc: string | null;
  appVersion: string | null;
};

export type AccountExportDeviceListDto = {
  version: number;
  signerKind: number;
  issuedAtMs: number;
  createdAtUtc: string;
  listHashBase64: string;
};

export type AccountExportGroupDto = {
  groupId: string;
  role: string;
  joinedAtUtc: string;
  leftAtUtc: string | null;
};

export type AccountExportHistoryBlobDto = {
  blobId: string;
  senderDeviceId: string;
  recipientDeviceId: string;
  sizeBytes: number;
  chunkCount: number;
  status: string;
  createdAtUtc: string;
  expiresAtUtc: string;
  completedAtUtc: string | null;
};

export type AccountExportAttachmentDto = {
  attachmentId: string;
  senderDeviceId: string | null;
  recipientUserId: string | null;
  groupId: string | null;
  plainSizeBytes: number;
  chunkCount: number;
  status: string;
  createdAtUtc: string;
  expiresAtUtc: string;
  completedAtUtc: string | null;
  downloadedAtUtc: string | null;
};

export type AccountExportDto = {
  schemaVersion: number;
  exportedAtUtc: string;
  e2eeNotice: string;
  account: AccountExportAccountDto;
  devices: AccountExportDeviceDto[];
  deviceLists: AccountExportDeviceListDto[];
  groups: AccountExportGroupDto[];
  pendingEnvelopesCount: number;
  historyBlobs: AccountExportHistoryBlobDto[];
  attachments: AccountExportAttachmentDto[];
};

/** Phase 1 MIK accounts + signed device lists (server: AccountsController). */
export class AccountsApi {
  constructor(private readonly client: ApiClient) {}

  createAccount(body: {
    username: string;
    signedDeviceListBase64: string;
    device: DeviceBundlePayload;
  }): Promise<CreateAccountResult> {
    return this.client.post<CreateAccountResult>("/accounts", body);
  }

  submitDeviceList(
    userId: string,
    body: { signedDeviceListBase64: string; addedDevices?: DeviceBundlePayload[] },
  ): Promise<SubmitDeviceListResult> {
    return this.client.post<SubmitDeviceListResult>(`/accounts/${userId}/device-lists`, body);
  }

  /** Rate-limited pre-check before the recovery words are shown (registration still re-checks). */
  usernameAvailable(username: string): Promise<UsernameAvailability> {
    return this.client.get<UsernameAvailability>(
      `/accounts/username-available?username=${encodeURIComponent(username)}`,
    );
  }

  /** Recovery on a new phone: find the account of this MIK (404 when none). Rate-limited, anonymous. */
  recoveryLookup(mikPublicBase64: string): Promise<RecoveryLookupDto> {
    return this.client.get<RecoveryLookupDto>(`/accounts/recovery?mik=${encodeURIComponent(mikPublicBase64)}`);
  }

  getDeviceLists(userId: string, fromVersion = 1): Promise<StoredDeviceListDto[]> {
    return this.client.get<StoredDeviceListDto[]>(`/accounts/${userId}/device-lists?fromVersion=${fromVersion}`);
  }

  /** SEC-22: download all server-side metadata stored for the authenticated account. */
  exportMyAccountData(): Promise<AccountExportDto> {
    return this.client.get<AccountExportDto>("/accounts/me/export");
  }

  /** SEC-22 / SEC-24: permanently delete the authenticated account using username + device-key step-up proof. */
  deleteMyAccount(body: DeleteAccountRequest): Promise<DeleteAccountResponse> {
    return this.client.delete<DeleteAccountResponse>("/accounts/me", body);
  }
}
