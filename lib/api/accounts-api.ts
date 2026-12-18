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
}
