import { ApiError, type ApiClient } from "@/lib/api/api-client";
import {
  isNativePirAvailable,
  nativeBuildRegisteredQuery,
  nativeBuildStatelessQuery,
  nativeCreateSession,
  nativeDecryptSlot,
  nativeEncryptSlot,
  nativeExtractSlot,
  nativeFreeSession,
} from "@/modules/gdot-pir/src";
import type { PirNativeCryptoAdapter, PirTransportAdapter } from "./pir-status-client";
import type { PirStatusMeta } from "./pir-status-types";

const PIR_HTTP_TIMEOUT_MS = 10_000;

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function hexToBase64(hex: string): string {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytesToBase64(out);
}

/** Real HTTP transport wired to GDOT-chat's authenticated ApiClient (home Registered + federated Stateless). */
export function createApiPirTransport(apiClient: ApiClient): PirTransportAdapter {
  return {
    async getMeta(): Promise<PirStatusMeta> {
      return await apiClient.get<PirStatusMeta>("/status/meta");
    },
    async registerSessionKey(yBodyBase64: string): Promise<void> {
      await apiClient.putOctetStream("/status/session-key", base64ToBytes(yBodyBase64), PIR_HTTP_TIMEOUT_MS);
    },
    async evictSessionKey(): Promise<void> {
      await apiClient.delete("/status/session-key");
    },
    async putSlot(slotBase64: string): Promise<void> {
      await apiClient.putOctetStream("/status/slot", base64ToBytes(slotBase64), PIR_HTTP_TIMEOUT_MS);
    },
    async deleteSlot(): Promise<{ newSlotIndex?: number } | void> {
      return await apiClient.delete<{ newSlotIndex?: number }>("/status/slot");
    },
    async queryHomeRegistered(queryBase64: string): Promise<{ status: number; responseBase64?: string }> {
      try {
        const resp = await apiClient.postOctetStream("/status/query", base64ToBytes(queryBase64), PIR_HTTP_TIMEOUT_MS);
        return { status: 200, responseBase64: bytesToBase64(resp) };
      } catch (err) {
        if (err instanceof ApiError) return { status: err.status };
        return { status: 503 };
      }
    },
    async queryFederatedStateless(serverDomain: string, queryBase64: string): Promise<{ status: number; responseBase64?: string }> {
      try {
        const res = await apiClient.post<{ responseBase64?: string }>(
          `/federation/status/query/${encodeURIComponent(serverDomain)}`,
          { queryBase64 },
        );
        return res?.responseBase64 ? { status: 200, responseBase64: res.responseBase64 } : { status: 503 };
      } catch (err) {
        if (err instanceof ApiError) return { status: err.status };
        return { status: 503 };
      }
    },
  };
}

/** Real native InsPIRe C2+ crypto adapter backed by modules/gdot-pir (returns null on platforms without native .so). */
export function createNativePirCryptoAdapter(): PirNativeCryptoAdapter | null {
  if (!isNativePirAvailable()) return null;
  return {
    createSession: (wSeedHex) => nativeCreateSession(hexToBase64(wSeedHex)),
    buildRegisteredQuery: (h, n, idx) => nativeBuildRegisteredQuery(h, n, idx),
    buildStatelessQuery: (h, n, idx) => nativeBuildStatelessQuery(h, n, idx),
    extractSlot: (h, r) => nativeExtractSlot(h, r),
    encryptSlot: (key, idx, online, unixS) => nativeEncryptSlot(bytesToBase64(key), idx, online, unixS),
    decryptSlot: (key, idx, slotB64) => nativeDecryptSlot(bytesToBase64(key), idx, slotB64),
    freeSession: (h) => nativeFreeSession(h),
  };
}
