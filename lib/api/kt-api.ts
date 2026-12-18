import { base64ToBytes } from "@/lib/crypto/encoding";
import type { KtHead } from "@/lib/identity/kt";
import type { KtCheckpoint, KtWitnessCosignature } from "@/lib/identity/kt-witness-verifier";

import type { ApiClient } from "./api-client";

/** Wire shapes of v1/kt (server: KtController / IdentityDtos.cs). */
export type KtTreeHeadDto = {
  treeSize: number;
  rootHashBase64: string;
  issuedAt: number;
  signatureBase64: string;
};

/** Round 6 Part 6b: one verified witness cosignature as served by the server. */
export type KtWitnessCosignatureDto = {
  witnessId: string;
  cosignedAt: number;
  signatureBase64: string;
};

/** Round 6 Part 6b: GET /v1/kt/checkpoint. */
export type KtCheckpointDto = {
  head: KtTreeHeadDto;
  cosignatures: KtWitnessCosignatureDto[];
};

export type KtInclusionDto = {
  leafIndex: number;
  treeSize: number;
  issuedAt: number;
  listHashBase64: string;
  auditPathBase64: string[];
  head: KtTreeHeadDto;
  cosignatures?: KtWitnessCosignatureDto[] | null;
};

export type KtConsistencyDto = { from: number; to: number; proofBase64: string[] };

export type KtInclusion = {
  leafIndex: number;
  treeSize: number;
  issuedAt: number;
  listHash: Uint8Array;
  auditPath: Uint8Array[];
  head: KtHead;
  cosignatures?: KtWitnessCosignature[];
};

export function ktHeadFromDto(d: KtTreeHeadDto): KtHead {
  return {
    treeSize: d.treeSize,
    root: base64ToBytes(d.rootHashBase64),
    issuedAt: d.issuedAt,
    signature: base64ToBytes(d.signatureBase64),
  };
}

export function ktCosignatureFromDto(d: KtWitnessCosignatureDto): KtWitnessCosignature {
  return {
    witnessId: d.witnessId,
    cosignedAt: d.cosignedAt,
    signature: base64ToBytes(d.signatureBase64),
  };
}

export function ktCheckpointFromDto(d: KtCheckpointDto): KtCheckpoint {
  return {
    head: ktHeadFromDto(d.head),
    cosignatures: (d.cosignatures ?? []).map(ktCosignatureFromDto),
  };
}

/** What KtVerifier needs from the server (an interface so tests can serve forked views). */
export interface KtSource {
  getHead(): Promise<KtHead>;
  getInclusion(userId: string, version: number, treeSize?: number): Promise<KtInclusion>;
  getConsistency(from: number, to: number): Promise<Uint8Array[]>;
  /** Round 6 Part 6b: head + bundled witness cosignatures (optional for older/mock sources). */
  getCheckpoint?(): Promise<KtCheckpoint>;
}

export class KtApi implements KtSource {
  constructor(private readonly client: ApiClient) {}

  async getHead(): Promise<KtHead> {
    return ktHeadFromDto(await this.client.get<KtTreeHeadDto>("/kt/head"));
  }

  async getCheckpoint(): Promise<KtCheckpoint> {
    return ktCheckpointFromDto(await this.client.get<KtCheckpointDto>("/kt/checkpoint"));
  }

  async getInclusion(userId: string, version: number, treeSize?: number): Promise<KtInclusion> {
    const q = `userId=${encodeURIComponent(userId)}&version=${version}` + (treeSize != null ? `&treeSize=${treeSize}` : "");
    const d = await this.client.get<KtInclusionDto>(`/kt/inclusion?${q}`);
    return {
      leafIndex: d.leafIndex,
      treeSize: d.treeSize,
      issuedAt: d.issuedAt,
      listHash: base64ToBytes(d.listHashBase64),
      auditPath: d.auditPathBase64.map(base64ToBytes),
      head: ktHeadFromDto(d.head),
      cosignatures: d.cosignatures ? d.cosignatures.map(ktCosignatureFromDto) : undefined,
    };
  }

  async getConsistency(from: number, to: number): Promise<Uint8Array[]> {
    const d = await this.client.get<KtConsistencyDto>(`/kt/consistency?from=${from}&to=${to}`);
    return d.proofBase64.map(base64ToBytes);
  }
}
