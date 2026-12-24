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

/** PERF-19: schema version emitted by the streaming export endpoint (includes trailing `complete: true`). */
export const EXPECTED_ACCOUNT_EXPORT_SCHEMA_VERSION = 2;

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
  complete: boolean;
};

/** Raised when a streamed account export is truncated, corrupted, incomplete, or uses an unsupported schema version. */
export class AccountExportValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AccountExportValidationError";
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * PERF-19: validates a parsed account export payload before saving or sharing.
 * Rejects wrong schema versions, missing/false `complete` marker, and missing required sections.
 */
export function validateAccountExport(value: unknown): AccountExportDto {
  if (!isPlainObject(value)) {
    throw new AccountExportValidationError(
      "The account export was incomplete or corrupted while downloading. Please try again.",
    );
  }
  if (value.schemaVersion !== EXPECTED_ACCOUNT_EXPORT_SCHEMA_VERSION) {
    const versionLabel =
      typeof value.schemaVersion === "number"
        ? "version " + value.schemaVersion
        : "an unknown version";
    throw new AccountExportValidationError(
      "The account export format (" + versionLabel + ") is not supported by this app version. Please update the app and try again.",
    );
  }
  if (value.complete !== true) {
    throw new AccountExportValidationError(
      "The account export did not finish completely. Please try again.",
    );
  }
  const hasRequiredSections =
    typeof value.exportedAtUtc === "string" &&
    typeof value.e2eeNotice === "string" &&
    isPlainObject(value.account) &&
    typeof value.account.userId === "string" &&
    typeof value.account.username === "string" &&
    Array.isArray(value.devices) &&
    Array.isArray(value.deviceLists) &&
    Array.isArray(value.groups) &&
    typeof value.pendingEnvelopesCount === "number" &&
    Array.isArray(value.historyBlobs) &&
    Array.isArray(value.attachments);
  if (!hasRequiredSections) {
    throw new AccountExportValidationError(
      "The account export was missing required data. Please try again.",
    );
  }
  return value as unknown as AccountExportDto;
}

/**
 * PERF-19: parses raw streamed JSON and validates schema version + trailing completeness marker.
 * Throws AccountExportValidationError on truncated/corrupted JSON so partial exports are never saved.
 */
export function parseAccountExportJson(rawJson: string): AccountExportDto {
  if (!rawJson || !rawJson.trim()) {
    throw new AccountExportValidationError(
      "The account export was empty or interrupted while downloading. Please try again.",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new AccountExportValidationError(
      "The account export was incomplete or corrupted while downloading. Please try again.",
    );
  }
  return validateAccountExport(parsed);
}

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

  /** SEC-22 / PERF-19: download and validate the streamed GDPR metadata export for the authenticated account. */
  async exportMyAccountData(): Promise<AccountExportDto> {
    const raw = await this.client.getText("/accounts/me/export");
    return parseAccountExportJson(raw);
  }

  /** SEC-22 / SEC-24: permanently delete the authenticated account using username + device-key step-up proof. */
  deleteMyAccount(body: DeleteAccountRequest): Promise<DeleteAccountResponse> {
    return this.client.delete<DeleteAccountResponse>("/accounts/me", body);
  }
}
