import type { ApiClient } from "@/lib/api/api-client";
import { CLIENT_VERSION } from "@/lib/config";
import type { PreKeyBundleDto } from "@/lib/api/api-types";
import type { KtCheckpoint, KtWitnessConfig } from "@/lib/identity/kt-witness-verifier";

import {
  evaluateRemoteKtWitnessPolicy,
  type IFederatedServerTrustStore,
} from "./federated-trust-store";
import type {
  FederatedServerTrustRecord,
  RemoteKtWitnessPolicyResult,
} from "./federation-types";
import { normalizeServerDomain, parseFederatedHandle } from "./handle-parser";

export interface FederationStatusResponse {
  enabled: boolean;
  serverDomain: string;
  peers: string[];
}

export interface FederationServerInfoResponse {
  protocolVersion: number;
  enabled: boolean;
  serverDomain: string;
  serverId: string;
  federationPublicKey: string;
  ktPublicKey: string;
  senderCertPublicKey?: string | null;
  libSignalTrustRootPublicKey?: string | null;
  ktWitnesses: readonly KtWitnessConfig[];
  ktWitnessQuorum: number;
  caPins: readonly string[];
}

export interface FederatedUserLookupRawResponse {
  userId: string;
  username: string;
  serverDomain: string;
  serverId: string;
  latestDeviceList?: {
    version: number;
    bodyBase64?: string;
    body?: string;
    signatureBase64?: string;
    signature?: string;
  } | null;
  ktInclusion?: {
    treeSize: number;
    leafIndex: number;
    leafHash: string;
    auditPath: string[];
  } | null;
  ktCheckpoint?: KtCheckpoint | null;
  serverInfo: FederationServerInfoResponse;
}

export interface VerifiedFederatedLookupResult {
  userId: string;
  username: string;
  serverDomain: string;
  canonicalHandle: string;
  serverId: string;
  trustRecord: FederatedServerTrustRecord;
  newlyPinned: boolean;
  ktPolicy: RemoteKtWitnessPolicyResult;
  raw: FederatedUserLookupRawResponse;
}

export interface FederatedPreKeysResponse {
  userId: string;
  serverDomain: string;
  bundles: PreKeyBundleDto[];
}

export interface FederatedSendMessagePayload {
  recipientServerDomain: string;
  recipientUserId: string;
  recipientDeviceId: string;
  messageType: number;
  ciphertextBase64: string;
  sealed?: boolean;
  deliveryAccessKeyBase64?: string | null;
  clientMessageId?: string | null;
  groupId?: string | null;
}

export interface FederatedSendMessageResponse {
  outboxId: string;
  idempotencyKey: string;
  status: string;
  remoteEnvelopeId?: string | null;
}

export interface FederatedGroupMemberRoute {
  userId: string;
  serverDomain: string;
  role?: "admin" | "member";
  active?: boolean;
}

export interface FederatedGroupOpPayload {
  epoch: number;
  bodyBase64: string;
  signatureBase64: string;
  signerUserId: string;
  signerDeviceId: string;
  createdAt?: string;
}

export interface FederatedGroupSyncResponse {
  groupId: string;
  homeServerDomain: string;
  peerResults: { serverDomain: string; synced: boolean; error?: string | null }[];
}

export interface FederatedGroupOpsResponse {
  groupId: string;
  homeServerDomain: string;
  members: FederatedGroupMemberRoute[];
  ops: FederatedGroupOpPayload[];
}

export interface FederatedGroupMessageEnvelope {
  recipientServerDomain: string;
  recipientUserId: string;
  recipientDeviceId: string;
  messageType: number;
  ciphertextBase64: string;
  sealed?: boolean;
  deliveryAccessKeyBase64?: string | null;
  clientMessageId?: string | null;
}

export interface FederatedGroupSendResponse {
  groupId: string;
  deliveries: {
    targetServerDomain: string;
    outboxId: string;
    idempotencyKey: string;
    status: string;
    envelopeCount: number;
  }[];
}

export class FederationVerificationError extends Error {
  constructor(
    readonly code: "TRUST_PIN_MISMATCH" | "KT_WITNESS_QUORUM_FAILED" | "INVALID_HANDLE",
    message: string,
  ) {
    super(message);
    this.name = "FederationVerificationError";
  }
}

export interface FederationClientTransport {
  getJson<T>(path: string): Promise<T>;
  postJson<T>(path: string, body: unknown): Promise<T>;
  getBinary(path: string, headers: Record<string, string>): Promise<{ bytes: Uint8Array; headers: Record<string, string> }>;
}

export function createApiFederationTransport(
  api: Pick<ApiClient, "get" | "post"> & { baseUrl?: string; getAccessToken?: () => Promise<string | null> },
): FederationClientTransport {
  return {
    getJson: <T>(path: string) => api.get<T>(path),
    postJson: <T>(path: string, body: unknown) => api.post<T>(path, body),
    getBinary: async (path: string, headers: Record<string, string>) => {
      const token = api.getAccessToken ? await api.getAccessToken() : null;
      const base = (api.baseUrl ?? "").replace(/\/+$/, "");
      const url = base + (path.startsWith("/") ? path : "/" + path);
      const res = await fetch(url, {
        method: "GET",
        headers: {
          "X-Gdot-Client": CLIENT_VERSION,
          ...headers,
          ...(token ? { Authorization: "Bearer " + token } : {}),
        },
      });
      if (!res.ok) {
        throw new Error("Federated attachment download failed (HTTP " + res.status + ")");
      }
      const buf = new Uint8Array(await res.arrayBuffer());
      const outHeaders: Record<string, string> = {};
      res.headers.forEach((v, k) => {
        outHeaders[k.toLowerCase()] = v;
      });
      return { bytes: buf, headers: outHeaders };
    },
  };
}

export class FederationClient {
  constructor(
    private readonly transport: FederationClientTransport,
    private readonly trustStore: IFederatedServerTrustStore,
  ) {}

  async getFederationStatus(): Promise<FederationStatusResponse> {
    return this.transport.getJson<FederationStatusResponse>("/federation/status");
  }

  async lookupFederatedUser(
    handle: string,
    localServerDomain?: string | null,
    nowMs: number = Date.now(),
  ): Promise<VerifiedFederatedLookupResult> {
    const parsed = parseFederatedHandle(handle, localServerDomain);
    if (!parsed || !parsed.isRemote || !parsed.serverDomain) {
      throw new FederationVerificationError(
        "INVALID_HANDLE",
        "Enter a federated handle in the form username@server-domain.",
      );
    }

    const q = encodeURIComponent(parsed.canonicalHandle);
    const raw = await this.transport.getJson<FederatedUserLookupRawResponse>(
      "/federation/lookup?handle=" + q,
    );

    const serverInfo = raw.serverInfo;
    const pinResult = await this.trustStore.verifyOrPinServer(
      {
        serverDomain: serverInfo.serverDomain || raw.serverDomain,
        serverId: serverInfo.serverId || raw.serverId,
        federationPublicKey: serverInfo.federationPublicKey,
        ktPublicKey: serverInfo.ktPublicKey,
        senderCertPublicKey: serverInfo.senderCertPublicKey ?? null,
        libSignalTrustRootPublicKey: serverInfo.libSignalTrustRootPublicKey ?? null,
        ktWitnesses: serverInfo.ktWitnesses ?? [],
        ktWitnessQuorum: serverInfo.ktWitnessQuorum ?? 0,
      },
      nowMs,
    );

    if (!pinResult.ok) {
      throw new FederationVerificationError("TRUST_PIN_MISMATCH", pinResult.detail);
    }

    const ktPolicy = evaluateRemoteKtWitnessPolicy({
      serverId: serverInfo.serverId || raw.serverId,
      witnesses: serverInfo.ktWitnesses ?? [],
      quorum: serverInfo.ktWitnessQuorum ?? 0,
      checkpoint: raw.ktCheckpoint ?? null,
      nowMs,
    });

    if (!ktPolicy.allowed) {
      throw new FederationVerificationError(
        "KT_WITNESS_QUORUM_FAILED",
        ktPolicy.reason ?? "Remote Key Transparency witness quorum verification failed.",
      );
    }

    const normDomain = normalizeServerDomain(raw.serverDomain) ?? parsed.serverDomain;
    return {
      userId: raw.userId,
      username: raw.username,
      serverDomain: normDomain,
      canonicalHandle: raw.username + "@" + normDomain,
      serverId: raw.serverId,
      trustRecord: pinResult.record,
      newlyPinned: pinResult.newlyPinned,
      ktPolicy,
      raw,
    };
  }

  async fetchFederatedPreKeys(
    serverDomain: string,
    userId: string,
  ): Promise<FederatedPreKeysResponse> {
    const norm = normalizeServerDomain(serverDomain);
    if (!norm) throw new Error("Invalid server domain: " + serverDomain);
    return this.transport.getJson<FederatedPreKeysResponse>(
      "/federation/prekeys?serverDomain=" + encodeURIComponent(norm) + "&userId=" + encodeURIComponent(userId),
    );
  }

  async sendFederatedMessage(
    payload: FederatedSendMessagePayload,
  ): Promise<FederatedSendMessageResponse> {
    return this.transport.postJson<FederatedSendMessageResponse>(
      "/federation/messages",
      payload,
    );
  }

  async downloadFederatedAttachment(params: {
    serverDomain: string;
    attachmentId: string;
    downloadToken: string;
    chunk?: number;
  }): Promise<{ bytes: Uint8Array; chunkCount?: number; chunkSize?: number; plainSize?: number }> {
    const norm = normalizeServerDomain(params.serverDomain);
    if (!norm) throw new Error("Invalid server domain: " + params.serverDomain);
    const query = typeof params.chunk === "number" ? "?chunk=" + params.chunk : "";
    const path = "/federation/attachments/" + encodeURIComponent(norm) + "/" + encodeURIComponent(params.attachmentId) + query;
    const res = await this.transport.getBinary(path, {
      "X-Gdot-Download-Token": params.downloadToken,
    });
    const parseIntOpt = (k: string) => {
      const v = res.headers[k];
      if (!v) return undefined;
      const n = Number.parseInt(v, 10);
      return Number.isFinite(n) ? n : undefined;
    };
    return {
      bytes: res.bytes,
      chunkCount: parseIntOpt("x-gdot-chunk-count"),
      chunkSize: parseIntOpt("x-gdot-chunk-size"),
      plainSize: parseIntOpt("x-gdot-plain-size"),
    };
  }

  async syncFederatedGroup(params: {
    groupId: string;
    encryptedMetadataBase64?: string | null;
    members: FederatedGroupMemberRoute[];
    ops: FederatedGroupOpPayload[];
  }): Promise<FederatedGroupSyncResponse> {
    return this.transport.postJson<FederatedGroupSyncResponse>("/federation/groups", params);
  }

  async fetchFederatedGroupOps(
    groupId: string,
    homeServerDomain: string,
    afterEpoch = 0,
  ): Promise<FederatedGroupOpsResponse> {
    const norm = normalizeServerDomain(homeServerDomain);
    if (!norm) throw new Error("Invalid home server domain: " + homeServerDomain);
    return this.transport.getJson<FederatedGroupOpsResponse>(
      "/federation/groups/" + encodeURIComponent(groupId) + "/ops?homeServerDomain=" + encodeURIComponent(norm) + "&afterEpoch=" + afterEpoch,
    );
  }

  async sendFederatedGroupMessage(
    groupId: string,
    envelopes: FederatedGroupMessageEnvelope[],
  ): Promise<FederatedGroupSendResponse> {
    return this.transport.postJson<FederatedGroupSendResponse>(
      "/federation/groups/" + encodeURIComponent(groupId) + "/messages",
      { envelopes },
    );
  }
}
