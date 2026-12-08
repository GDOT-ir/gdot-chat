import { base64ToBytes } from "@/lib/crypto/encoding";
import type { KtHead } from "@/lib/identity/kt";

import type { ApiClient } from "./api-client";

/** Wire shapes of v1/kt (server: KtController / IdentityDtos.cs). */
export type KtTreeHeadDto = {
  treeSize: number;
  rootHashBase64: string;
  issuedAt: number;
  signatureBase64: string;
};

export type KtInclusionDto = {
  leafIndex: number;
  treeSize: number;
  issuedAt: number;
  listHashBase64: string;
  auditPathBase64: string[];
  head: KtTreeHeadDto;
};

export type KtConsistencyDto = { from: number; to: number; proofBase64: string[] };

export type KtInclusion = {
  leafIndex: number;
  treeSize: number;
  issuedAt: number;
  listHash: Uint8Array;
  auditPath: Uint8Array[];
  head: KtHead;
};

export function ktHeadFromDto(d: KtTreeHeadDto): KtHead {
  return {
    treeSize: d.treeSize,
    root: base64ToBytes(d.rootHashBase64),
    issuedAt: d.issuedAt,
    signature: base64ToBytes(d.signatureBase64),
  };
}

/** What KtVerifier needs from the server (an interface so tests can serve forked views). */
export interface KtSource {
  getHead(): Promise<KtHead>;
  getInclusion(userId: string, version: number, treeSize?: number): Promise<KtInclusion>;
  getConsistency(from: number, to: number): Promise<Uint8Array[]>;
}

export class KtApi implements KtSource {
  constructor(private readonly client: ApiClient) {}

  async getHead(): Promise<KtHead> {
    return ktHeadFromDto(await this.client.get<KtTreeHeadDto>("/kt/head"));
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
    };
  }

  async getConsistency(from: number, to: number): Promise<Uint8Array[]> {
    const d = await this.client.get<KtConsistencyDto>(`/kt/consistency?from=${from}&to=${to}`);
    return d.proofBase64.map(base64ToBytes);
  }
}
