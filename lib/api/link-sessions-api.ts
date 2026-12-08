import type { ApiClient } from "./api-client";
import type { DeviceBundlePayload, SubmitDeviceListResult } from "./accounts-api";

/** Header carrying the QR secret (base64). Never put the secret in a URL. */
export const LINK_SECRET_HEADER = "X-Link-Secret";

export type CreateLinkSessionBody = {
  secretHashBase64: string;
  ephemeralPublicBase64: string;
  identityKeyBase64: string;
  dskPublicBase64: string;
  hwLevel: number;
  device: DeviceBundlePayload;
};

export type CreateLinkSessionResult = { linkId: string; expiresAt: string };

export type LinkSessionStatus = "waiting" | "cosign_pending" | "approved";

export type LinkSessionDto = {
  linkId: string;
  deviceId: string;
  registrationId: number;
  identityKeyBase64: string;
  dskPublicBase64: string;
  hwLevel: number;
  ephemeralPublicBase64: string;
  expiresAt: string;
  status: LinkSessionStatus;
};

export type LinkSessionResultDto = {
  status: LinkSessionStatus;
  userId: string | null;
  approvalCiphertextBase64: string | null;
};

export type CosignRequestDto = {
  linkId: string;
  firstDeviceId: string;
  draftBodyBase64: string;
  firstSignatureBase64: string;
  newDevice: LinkSessionDto;
};

/**
 * Phase 1 step 8: QR device linking (server: LinkSessionsController). The new device opens a
 * session anonymously and polls for the sealed approval; an ACTIVE own device reads the session
 * (after scanning the QR), then approves it with a signed device list: pending (its DSK), instant
 * (MIK) or instant by two devices (cosign-draft + cosign).
 */
export class LinkSessionsApi {
  constructor(private readonly client: ApiClient) {}

  create(body: CreateLinkSessionBody): Promise<CreateLinkSessionResult> {
    return this.client.post<CreateLinkSessionResult>("/link-sessions", body);
  }

  result(linkId: string, secretBase64: string): Promise<LinkSessionResultDto> {
    return this.client.getWithHeaders<LinkSessionResultDto>(`/link-sessions/${linkId}/result`, {
      [LINK_SECRET_HEADER]: secretBase64,
    });
  }

  get(linkId: string, secretBase64: string): Promise<LinkSessionDto> {
    return this.client.getWithHeaders<LinkSessionDto>(`/link-sessions/${linkId}`, {
      [LINK_SECRET_HEADER]: secretBase64,
    });
  }

  approve(
    linkId: string,
    body: { secretBase64: string; signedDeviceListBase64: string; approvalCiphertextBase64: string },
  ): Promise<SubmitDeviceListResult> {
    return this.client.post<SubmitDeviceListResult>(`/link-sessions/${linkId}/approve`, body);
  }

  cosignDraft(
    linkId: string,
    body: { secretBase64: string; draftBodyBase64: string; firstSignatureBase64: string; approvalCiphertextBase64: string },
  ): Promise<void> {
    return this.client.post<void>(`/link-sessions/${linkId}/cosign-draft`, body);
  }

  cosignRequests(): Promise<CosignRequestDto[]> {
    return this.client.get<CosignRequestDto[]>("/link-sessions/cosign-requests");
  }

  cosign(linkId: string, signatureBase64: string): Promise<SubmitDeviceListResult> {
    return this.client.post<SubmitDeviceListResult>(`/link-sessions/${linkId}/cosign`, { signatureBase64 });
  }
}
