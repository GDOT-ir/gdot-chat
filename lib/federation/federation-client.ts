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

export const DEFAULT_FEDERATED_GROUP_OPS_PAGE_SIZE = 200;

export interface FederatedGroupOpsResponse {
  groupId: string;
  homeServerDomain: string;
  members: FederatedGroupMemberRoute[];
  ops: FederatedGroupOpPayload[];
  hasMore?: boolean;
  nextAfterEpoch?: number | null;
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
        throw new FederatedAttachmentDownloadError(
          "Federated attachment download failed (HTTP " + res.status + ")",
          res.status,
          parseRetryAfterSeconds(res.headers.get("retry-after")),
        );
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

/** Error from a federated attachment download; carries the HTTP status (null = network failure). */
export class FederatedAttachmentDownloadError extends Error {
  constructor(
    message: string,
    public readonly status: number | null,
    public readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "FederatedAttachmentDownloadError";
  }
}

export interface FederatedChunkDownloadOptions {
  /** Total attempts per chunk, including the first one (default 4). */
  maxAttempts?: number;
  /** First backoff delay in ms; doubles on every retry (default 500). */
  baseDelayMs?: number;
  /** Upper bound for a single backoff delay in ms (default 8000). */
  maxDelayMs?: number;
  /** Injectable sleep (tests). */
  sleep?: (ms: number) => Promise<void>;
}

function parseRetryAfterSeconds(v: string | null): number | undefined {
  if (!v) return undefined;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

/** HTTP status carried by an error (FederatedAttachmentDownloadError, ApiError, or the legacy "(HTTP nnn)" message). */
export function federatedDownloadErrorStatus(e: unknown): number | null {
  const err = e as { status?: unknown; message?: unknown } | null;
  if (err && typeof err.status === "number") return err.status;
  if (err && typeof err.message === "string") {
    const m = /\(HTTP (\d{3})\)/.exec(err.message);
    if (m) return Number.parseInt(m[1]!, 10);
  }
  return null;
}

/** Transient = worth retrying the same chunk: network failure, timeout, 408, 429, or any 5xx. */
export function isTransientFederatedDownloadError(e: unknown): boolean {
  const status = federatedDownloadErrorStatus(e);
  if (status === null) {
    // Unknown errors without a status are treated as network failures, except explicit aborts.
    const name = (e as { name?: string } | null)?.name;
    return name !== "AbortError";
  }
  return status === 408 || status === 429 || status >= 500;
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

  /**
   * PERF-10 Option 2: federated attachment download, one encrypted chunk per request.
   *
   *  - `chunk` given: fetches exactly that chunk (with per-chunk retry).
   *  - `chunk` omitted: fetches chunk 0, 1, ... N-1 in order via ?chunk=i and concatenates them,
   *    returning exactly the same bytes the old single full-file request returned. N comes from
   *    the pointer/metadata chunkCount when known, otherwise from the X-Gdot-Chunk-Count header
   *    of chunk 0.
   *  - Each chunk is retried on its own with bounded exponential backoff on transient failures
   *    (network errors, timeouts, 408, 429, 5xx). A drop on chunk k re-fetches only chunk k; chunks
   *    0..k-1 are kept. Non-transient errors (400/401/403/404/409/413...) fail immediately.
   */
  async downloadFederatedAttachment(params: {
    serverDomain: string;
    attachmentId: string;
    downloadToken: string;
    chunk?: number;
    /** Known chunk count from the attachment pointer/metadata (optional). */
    chunkCount?: number;
    retry?: FederatedChunkDownloadOptions;
  }): Promise<{ bytes: Uint8Array; chunkCount?: number; chunkSize?: number; plainSize?: number }> {
    const norm = normalizeServerDomain(params.serverDomain);
    if (!norm) throw new Error("Invalid server domain: " + params.serverDomain);

    if (typeof params.chunk === "number") {
      return this.fetchFederatedChunkWithRetry(norm, params.attachmentId, params.downloadToken, params.chunk, params.retry);
    }

    const parts: Uint8Array[] = [];
    const first = await this.fetchFederatedChunkWithRetry(norm, params.attachmentId, params.downloadToken, 0, params.retry);
    parts.push(first.bytes);

    const known = typeof params.chunkCount === "number" && Number.isInteger(params.chunkCount) && params.chunkCount > 0
      ? params.chunkCount
      : undefined;
    const total = first.chunkCount ?? known ?? 1;
    if (!Number.isInteger(total) || total < 1) {
      throw new Error("Federated attachment reported an invalid chunk count: " + String(total));
    }

    for (let i = 1; i < total; i++) {
      const part = await this.fetchFederatedChunkWithRetry(norm, params.attachmentId, params.downloadToken, i, params.retry);
      parts.push(part.bytes);
    }

    let length = 0;
    for (const p of parts) length += p.byteLength;
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const p of parts) {
      bytes.set(p, offset);
      offset += p.byteLength;
    }

    return {
      bytes,
      chunkCount: first.chunkCount ?? total,
      chunkSize: first.chunkSize,
      plainSize: first.plainSize,
    };
  }

  private async fetchFederatedChunkWithRetry(
    normDomain: string,
    attachmentId: string,
    downloadToken: string,
    chunkIndex: number,
    retry?: FederatedChunkDownloadOptions,
  ): Promise<{ bytes: Uint8Array; chunkCount?: number; chunkSize?: number; plainSize?: number }> {
    const maxAttempts = Math.max(1, retry?.maxAttempts ?? 4);
    const baseDelayMs = Math.max(0, retry?.baseDelayMs ?? 500);
    const maxDelayMs = Math.max(baseDelayMs, retry?.maxDelayMs ?? 8000);
    const sleep = retry?.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const path =
      "/federation/attachments/" +
      encodeURIComponent(normDomain) +
      "/" +
      encodeURIComponent(attachmentId) +
      "?chunk=" +
      chunkIndex;

    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const res = await this.transport.getBinary(path, {
          "X-Gdot-Download-Token": downloadToken,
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
      } catch (e) {
        lastError = e;
        if (attempt >= maxAttempts || !isTransientFederatedDownloadError(e)) throw e;
        let delay = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt - 1));
        const retryAfter = (e as { retryAfterSeconds?: unknown } | null)?.retryAfterSeconds;
        if (typeof retryAfter === "number" && retryAfter > 0) {
          // Honour Retry-After from 429s, but never wait longer than maxDelayMs.
          delay = Math.min(maxDelayMs, Math.max(delay, retryAfter * 1000));
        }
        await sleep(delay);
      }
    }
    throw lastError instanceof Error ? lastError : new Error("Federated attachment download failed");
  }

  async syncFederatedGroup(params: {
    groupId: string;
    encryptedMetadataBase64?: string | null;
    members: FederatedGroupMemberRoute[];
    ops: FederatedGroupOpPayload[];
  }): Promise<FederatedGroupSyncResponse> {
    return this.transport.postJson<FederatedGroupSyncResponse>("/federation/groups", params);
  }

  async fetchFederatedGroupOpsPage(
    groupId: string,
    homeServerDomain: string,
    afterEpoch = 0,
    limit = DEFAULT_FEDERATED_GROUP_OPS_PAGE_SIZE,
  ): Promise<FederatedGroupOpsResponse> {
    const norm = normalizeServerDomain(homeServerDomain);
    if (!norm) throw new Error("Invalid home server domain: " + homeServerDomain);
    const safeAfter = Math.max(0, Math.trunc(afterEpoch));
    const clampedLimit = Math.min(DEFAULT_FEDERATED_GROUP_OPS_PAGE_SIZE, Math.max(1, Math.trunc(limit)));
    return this.transport.getJson<FederatedGroupOpsResponse>(
      "/federation/groups/" +
        encodeURIComponent(groupId) +
        "/ops?homeServerDomain=" +
        encodeURIComponent(norm) +
        "&afterEpoch=" +
        safeAfter +
        "&limit=" +
        clampedLimit,
    );
  }

  async fetchFederatedGroupOps(
    groupId: string,
    homeServerDomain: string,
    afterEpoch = 0,
    limit = DEFAULT_FEDERATED_GROUP_OPS_PAGE_SIZE,
  ): Promise<FederatedGroupOpsResponse> {
    let cursor = Math.max(0, Math.trunc(afterEpoch));
    const allOps: FederatedGroupOpPayload[] = [];
    const seenEpochs = new Set<number>();
    let first: FederatedGroupOpsResponse | null = null;
    let lastMembers: FederatedGroupMemberRoute[] = [];
    while (true) {
      const page = await this.fetchFederatedGroupOpsPage(groupId, homeServerDomain, cursor, limit);
      if (!first) first = page;
      lastMembers = page.members;
      for (const op of page.ops) {
        if (!seenEpochs.has(op.epoch)) {
          seenEpochs.add(op.epoch);
          allOps.push(op);
        }
      }
      if (!page.hasMore || page.ops.length === 0) break;
      const nextCursor = page.nextAfterEpoch ?? page.ops[page.ops.length - 1]!.epoch;
      if (nextCursor <= cursor) break;
      cursor = nextCursor;
    }
    allOps.sort((a, b) => a.epoch - b.epoch);
    return {
      groupId: first!.groupId,
      homeServerDomain: first!.homeServerDomain,
      members: lastMembers,
      ops: allOps,
      hasMore: false,
      nextAfterEpoch: null,
    };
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
