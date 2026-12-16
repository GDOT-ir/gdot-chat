import type { ApiClient } from "./api-client";
import { MEDIA_CHUNK_TIMEOUT_MS } from "@/lib/config";

/** Phase 3 round 1b — encrypted chat-history segments for one other device of this account. */
export interface CreateHistoryBlobResponse {
  blobId: string;
  chunkSizeBytes: number;
  chunkCount: number;
  expiresAt: string;
}

export interface HistoryBlobsApiLike {
  create(body: { recipientDeviceId: string; sizeBytes: number }): Promise<CreateHistoryBlobResponse>;
  putChunk(blobId: string, index: number, bytes: Uint8Array, signal?: AbortSignal): Promise<void>;
  complete(blobId: string): Promise<void>;
  getChunk(blobId: string, index: number, signal?: AbortSignal): Promise<Uint8Array>;
  downloadComplete(blobId: string): Promise<void>;
  delete(blobId: string): Promise<void>;
}

export class HistoryBlobsApi implements HistoryBlobsApiLike {
  constructor(private readonly client: ApiClient) {}

  create(body: { recipientDeviceId: string; sizeBytes: number }): Promise<CreateHistoryBlobResponse> {
    return this.client.postPriority<CreateHistoryBlobResponse>("/history-blobs", body);
  }

  putChunk(blobId: string, index: number, bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
    return this.client.putOctetStream(`/history-blobs/${blobId}/chunks/${index}`, bytes, MEDIA_CHUNK_TIMEOUT_MS, signal);
  }

  complete(blobId: string): Promise<void> {
    return this.client.postPriority<void>(`/history-blobs/${blobId}/complete`);
  }

  getChunk(blobId: string, index: number, signal?: AbortSignal): Promise<Uint8Array> {
    return this.client.getOctetStream(`/history-blobs/${blobId}/chunks/${index}`, MEDIA_CHUNK_TIMEOUT_MS, signal);
  }

  downloadComplete(blobId: string): Promise<void> {
    return this.client.postPriority<void>(`/history-blobs/${blobId}/download-complete`);
  }

  delete(blobId: string): Promise<void> {
    return this.client.delete<void>(`/history-blobs/${blobId}`);
  }
}
