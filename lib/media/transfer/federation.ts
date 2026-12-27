/**
 * Pure federation descriptor helpers and thin network adapters for PERF-10
 * federated media selection and attachment existence checks.
 */
import { ApiError } from "@/lib/api/api-client";
import { federatedDownloadErrorStatus } from "@/lib/federation/federation-client";
import { normalizeServerDomain } from "@/lib/federation/handle-parser";
import type { MediaTransferCtx, RemoteFederationSource } from "./types";

/** Pure helper: extract normalized (serverDomain, downloadToken) if both are present. */
export function normalizeFederationPair(
  serverDomain: string | null | undefined,
  downloadToken: string | null | undefined,
): RemoteFederationSource | null {
  const domain = normalizeServerDomain(serverDomain ?? null);
  const token = downloadToken?.trim();
  return domain && token ? { serverDomain: domain, downloadToken: token } : null;
}

/** Pure helper: map server create response fields to descriptor federation fields. */
export function federationFieldsFromCreate(
  federationEnabled: boolean,
  created: {
    federationDownloadToken?: string | null;
    serverDomain?: string | null;
  },
): { serverDomain?: string; downloadToken?: string } {
  if (!federationEnabled) return {};
  const pair = normalizeFederationPair(created.serverDomain, created.federationDownloadToken);
  return pair ? { serverDomain: pair.serverDomain, downloadToken: pair.downloadToken } : {};
}

/** Pure helper: determine whether an error means the attachment is missing on server (404). */
export function isNotFoundTransferError(error: unknown, isRemote: boolean): boolean {
  if (error instanceof ApiError && error.status === 404) return true;
  return isRemote && federatedDownloadErrorStatus(error) === 404;
}

/** Pure helper: determine whether an API status indicates a blob definitely does not live locally. */
export function isRemoteProbeStatus(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 404 || error.status === 410 || error.status === 403);
}

export async function localServerDomain(ctx: MediaTransferCtx): Promise<string | null> {
  const cached = ctx.getLocalServerDomainCache();
  if (cached) return cached;
  try {
    const d = normalizeServerDomain(await ctx.federation!.getLocalServerDomain());
    if (d) ctx.setLocalServerDomainCache(d);
    return d;
  } catch {
    return null;
  }
}

/**
 * Returns the remote source when this attachment must be fetched through federation:
 * federation is wired, the descriptor carries a domain + token, and that domain is not ours.
 * If our own domain cannot be resolved (status endpoint unreachable), ask our relay whether it
 * has the blob: if it does, it is local; if it answers 404/410/403, it lives on the remote server.
 */
export async function remoteFederationSource(
  ctx: MediaTransferCtx,
  serverDomain: string | null | undefined,
  downloadToken: string | null | undefined,
  attachmentId?: string,
): Promise<RemoteFederationSource | null> {
  if (!ctx.federation) return null;
  const pair = normalizeFederationPair(serverDomain, downloadToken);
  if (!pair) return null;
  const local = await localServerDomain(ctx);
  if (local) return local === pair.serverDomain ? null : pair;
  if (attachmentId) {
    try {
      // sealed-fallback-allow: recipient-download-remote-probe
      await ctx.attachmentsApi.getStatus(attachmentId);
      return null;
    } catch (e) {
      return isRemoteProbeStatus(e) ? pair : null;
    }
  }
  return pair;
}

export async function attachmentExists(
  ctx: Pick<MediaTransferCtx, "attachmentsApi"> &
    Partial<
      Pick<
        MediaTransferCtx,
        "getSealedSenderApi" | "isSealedSenderEnabled" | "anonymousUploadTokens"
      >
    >,
  attachmentId: string,
): Promise<boolean> {
  // SEC-104: Under sealed sender, never probe an anonymous attachment with a Bearer JWT.
  // Use the anonymous upload-token route while the upload token is still live; once complete,
  // UploadTokenHash is cleared server-side so return false without sending Authorization.
  if (ctx.getSealedSenderApi?.() && ctx.isSealedSenderEnabled?.()) {
    const token = ctx.anonymousUploadTokens?.get(attachmentId);
    if (!token) return false;
    try {
      await ctx.getSealedSenderApi()!.getAnonymousAttachmentStatus(token, attachmentId);
      return true;
    } catch (e) {
      if (e instanceof ApiError && (e.status === 404 || e.status === 410)) {
        return false;
      }
      throw e;
    }
  }
  try {
    // sealed-fallback-allow: user-chosen-identified
    await ctx.attachmentsApi.getStatus(attachmentId);
    return true;
  } catch (e) {
    if (e instanceof ApiError && (e.status === 404 || e.status === 410)) {
      return false;
    }
    throw e;
  }
}
