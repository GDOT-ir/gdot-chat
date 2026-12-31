import type { ApiClient } from "./api-client";
import {
  ATTACHMENT_DOWNLOAD_TOKEN_HASH_HEADER,
  type AttachmentStatusDto,
  type CreateAttachmentRequest,
  type CreateAttachmentResponse,
} from "./attachments-api";
import { MEDIA_CHUNK_TIMEOUT_MS } from "@/lib/config";

export const UPLOAD_TOKEN_HEADER = "X-Gdot-Upload-Token";

export interface SenderCertificateDto {
  certificateBase64: string;
  issuedAt: string;
  expiresAt: string;
  serverId: string;
  libSignalCertificateBase64?: string | null;
}

export interface UpdateDeliveryAccessRequest {
  deliveryAccessKeyHashBase64: string | null;
  allowUnidentifiedFromAnyone: boolean;
  sealedSenderSupported: boolean;
}

export interface DeliveryAccessStatusDto {
  sealedSenderSupported: boolean;
  allowUnidentifiedFromAnyone: boolean;
  hasDeliveryAccessKey: boolean;
}

export interface DeviceSealedCapabilityDto {
  deviceId: string;
  sealedSenderSupported: boolean;
  allowUnidentifiedFromAnyone: boolean;
}

export interface SendSealedMessageRequest {
  recipientUserId: string;
  recipientDeviceId: string;
  sealedBase64: string;
  accessKeyBase64?: string | null;
}

export interface SealedGroupRecipientItem {
  recipientDeviceId: string;
  sealedBase64: string;
  accessKeyBase64?: string | null;
}

export interface SendSealedGroupMessageRequest {
  sealed: SealedGroupRecipientItem[];
  accessKeyBase64?: string | null;
}

export interface SendSealedGroupMessageResponse {
  deliveredCount: number;
}

export interface IssueUploadTokenRequest {
  recipientUserId?: string;
  groupId?: string;
  sizeBytes: number;
}

export interface IssueUploadTokenResponse {
  uploadTokenBase64: string;
  expiresAt: string;
}

export class SealedSenderApi {
  constructor(private readonly client: ApiClient) {}

  getSenderCertificate(): Promise<SenderCertificateDto> {
    return this.client.getPriority<SenderCertificateDto>("/sealed/sender-certificate");
  }

  updateDeliveryAccess(body: UpdateDeliveryAccessRequest): Promise<void> {
    return this.client.put<void>("/devices/me/delivery-access", body);
  }

  getDeliveryAccess(): Promise<DeliveryAccessStatusDto> {
    return this.client.get<DeliveryAccessStatusDto>("/devices/me/delivery-access");
  }

  getUserCapabilities(userId: string): Promise<DeviceSealedCapabilityDto[]> {
    return this.client.getPriority<DeviceSealedCapabilityDto[]>("/users/" + userId + "/sealed-capabilities");
  }

  updateGroupDeliveryAccess(groupId: string, deliveryAccessKeyHashBase64: string | null): Promise<void> {
    return this.client.put<void>("/groups/" + groupId + "/delivery-access", {
      deliveryAccessKeyHashBase64,
    });
  }

  sendSealedMessage(body: SendSealedMessageRequest): Promise<{ envelopeId: string }> {
    return this.client.postAnonymous<{ envelopeId: string }>("/sealed/messages", body);
  }

  sendSealedGroupMessage(
    groupId: string,
    body: SendSealedGroupMessageRequest,
  ): Promise<SendSealedGroupMessageResponse> {
    return this.client.postAnonymous<SendSealedGroupMessageResponse>(
      "/sealed/groups/" + groupId + "/messages",
      body,
    );
  }

  issueAttachmentUploadToken(body: IssueUploadTokenRequest): Promise<IssueUploadTokenResponse> {
    return this.client.postPriority<IssueUploadTokenResponse>(
      "/sealed/attachments/upload-token",
      body,
    );
  }

  createAnonymousAttachment(
    uploadTokenBase64: string,
    body: CreateAttachmentRequest,
    downloadTokenHash: string,
  ): Promise<CreateAttachmentResponse> {
    return this.client.postAnonymous<CreateAttachmentResponse>("/sealed/attachments", body, {
      [UPLOAD_TOKEN_HEADER]: uploadTokenBase64,
      [ATTACHMENT_DOWNLOAD_TOKEN_HASH_HEADER]: downloadTokenHash,
    });
  }

  getAnonymousAttachmentStatus(
    uploadTokenBase64: string,
    attachmentId: string,
  ): Promise<AttachmentStatusDto> {
    return this.client.getAnonymous<AttachmentStatusDto>(
      "/sealed/attachments/" + attachmentId,
      { [UPLOAD_TOKEN_HEADER]: uploadTokenBase64 },
    );
  }

  putAnonymousAttachmentChunk(
    uploadTokenBase64: string,
    attachmentId: string,
    index: number,
    ciphertext: Uint8Array,
    signal?: AbortSignal,
  ): Promise<void> {
    return this.client.putAnonymousOctetStream(
      "/sealed/attachments/" + attachmentId + "/chunks/" + index,
      ciphertext,
      { [UPLOAD_TOKEN_HEADER]: uploadTokenBase64 },
      MEDIA_CHUNK_TIMEOUT_MS,
      signal,
    );
  }

  completeAnonymousAttachment(
    uploadTokenBase64: string,
    attachmentId: string,
  ): Promise<void> {
    return this.client.postAnonymous<void>(
      "/sealed/attachments/" + attachmentId + "/complete",
      undefined,
      { [UPLOAD_TOKEN_HEADER]: uploadTokenBase64 },
    );
  }

  deleteAnonymousAttachment(
    uploadTokenBase64: string,
    attachmentId: string,
  ): Promise<void> {
    return this.client.deleteAnonymous("/sealed/attachments/" + attachmentId, {
      [UPLOAD_TOKEN_HEADER]: uploadTokenBase64,
    });
  }
}
