import type { ApiClient } from "./api-client";
import { MEDIA_CHUNK_TIMEOUT_MS } from "@/lib/config";

export const PREVIOUS_BLOB_ID_HEADER = "X-Gdot-Previous-Blob-Id";
export const DOWNLOAD_TOKEN_HASH_HEADER = "X-Gdot-Download-Token-Hash";
export const DOWNLOAD_TOKEN_HEADER = "X-Gdot-Download-Token";
export const FEDERATION_ATTACHMENT_TOKEN_HEADER = DOWNLOAD_TOKEN_HEADER;

export interface UploadProfilePhotoResponse {
  blobId: string;
  sizeBytes: number;
  updatedAt: string;
  federationToken?: string | null;
  federationDomain?: string | null;
}

export class ProfilePhotoApi {
  constructor(private readonly client: ApiClient) {}

  upload(
    blobId: string,
    ciphertext: Uint8Array,
    previousBlobId: string | null | undefined,
    downloadTokenHash: string,
    signal?: AbortSignal,
  ): Promise<UploadProfilePhotoResponse> {
    const extraHeaders: Record<string, string> = {
      [DOWNLOAD_TOKEN_HASH_HEADER]: downloadTokenHash,
    };
    if (previousBlobId !== undefined) {
      extraHeaders[PREVIOUS_BLOB_ID_HEADER] = previousBlobId === null ? "none" : previousBlobId;
    }
    return this.client.putOctetStreamJson<UploadProfilePhotoResponse>(
      `/profile-photos/${blobId}`,
      ciphertext,
      MEDIA_CHUNK_TIMEOUT_MS,
      extraHeaders,
      signal,
    );
  }

  deleteOwn(): Promise<void> {
    return this.client.delete<void>("/profile-photos");
  }

  downloadAnonymous(
    blobId: string,
    downloadToken: string,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    return this.client.getAnonymousOctetStream(
      `/profile-photos/${blobId}/anonymous`,
      MEDIA_CHUNK_TIMEOUT_MS,
      signal,
      { [DOWNLOAD_TOKEN_HEADER]: downloadToken },
    );
  }

  downloadFederated(
    serverDomain: string,
    blobId: string,
    downloadToken: string,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    return this.client.getOctetStream(
      `/federation/profile-photos/${encodeURIComponent(serverDomain)}/${blobId}`,
      MEDIA_CHUNK_TIMEOUT_MS,
      signal,
      { [FEDERATION_ATTACHMENT_TOKEN_HEADER]: downloadToken },
    );
  }
}
