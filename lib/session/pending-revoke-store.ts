import * as SecureStore from "expo-secure-store";

import { ApiClient, ApiError } from "@/lib/api/api-client";
import { AuthApi } from "@/lib/api/auth-api";
import { REFRESH_TOKEN_SECURE_STORE_OPTIONS } from "@/lib/session/auth-store";

import { activeNames } from "@/lib/servers/active-profile";
import { MemoryAuthStore } from "@/lib/session/memory-auth-store";

/**
 * SEC-04 offline logout: when the server could not be told about a logout, the old device's
 * refresh token is kept here (and only here) so the revoke can be replayed later. This key is
 * deliberately NOT part of the destructive wipe. It holds nothing but revoke credentials.
 */
/** Round 4: per profile, so a queued token is only ever sent to the server that issued it. */
export const PENDING_REVOKE_KEY = activeNames().secureKey("gdot.auth.pendingRevoke");
const MAX_QUEUED = 5;

export interface IPendingRevokeStore {
  list(): Promise<string[]>;
  add(refreshToken: string): Promise<void>;
  remove(refreshToken: string): Promise<void>;
}

export class SecureStorePendingRevokeStore implements IPendingRevokeStore {
  async list(): Promise<string[]> {
    const raw = await SecureStore.getItemAsync(PENDING_REVOKE_KEY);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? parsed.filter((t): t is string => typeof t === "string" && t.length > 0) : [];
    } catch {
      return [];
    }
  }

  private async write(tokens: string[]): Promise<void> {
    if (tokens.length === 0) {
      await SecureStore.deleteItemAsync(PENDING_REVOKE_KEY);
      return;
    }
    await SecureStore.setItemAsync(
      PENDING_REVOKE_KEY,
      JSON.stringify(tokens),
      REFRESH_TOKEN_SECURE_STORE_OPTIONS,
    );
  }

  async add(refreshToken: string): Promise<void> {
    const tokens = (await this.list()).filter((t) => t !== refreshToken);
    tokens.push(refreshToken);
    await this.write(tokens.slice(-MAX_QUEUED));
  }

  async remove(refreshToken: string): Promise<void> {
    await this.write((await this.list()).filter((t) => t !== refreshToken));
  }
}

export class MemoryPendingRevokeStore implements IPendingRevokeStore {
  readonly tokens: string[] = [];
  async list() {
    return [...this.tokens];
  }
  async add(refreshToken: string) {
    if (!this.tokens.includes(refreshToken)) this.tokens.push(refreshToken);
    while (this.tokens.length > MAX_QUEUED) this.tokens.shift();
  }
  async remove(refreshToken: string) {
    const i = this.tokens.indexOf(refreshToken);
    if (i >= 0) this.tokens.splice(i, 1);
  }
}

export type RevokeOutcome =
  | { kind: "revoked" }
  | { kind: "already-dead" }
  /** Server unreachable: keep the (possibly rotated) token for a later retry. */
  | { kind: "kept"; token: string };

/**
 * Replay one queued revoke with its own throwaway session: refresh the old token (proves it is
 * still live and yields an access token for that old device), then logout. Never touches the
 * current signed-in AuthStore.
 */
export async function revokeWithRefreshToken(
  refreshToken: string,
  opts: { baseUrl?: string } = {},
): Promise<RevokeOutcome> {
  const scratch = new MemoryAuthStore();
  const api = new AuthApi(new ApiClient(scratch, opts.baseUrl));
  try {
    const auth = await api.refresh(refreshToken);
    await scratch.setTokens(auth);
  } catch (e) {
    // 400/401/403: revoked, reused, expired or unknown — nothing left to revoke.
    if (e instanceof ApiError && e.status >= 400 && e.status < 500 && e.status !== 429) {
      return { kind: "already-dead" };
    }
    return { kind: "kept", token: refreshToken };
  }
  try {
    await api.logout();
    return { kind: "revoked" };
  } catch (e) {
    if (e instanceof ApiError && (e.status === 401 || e.status === 403)) return { kind: "already-dead" };
    // The refresh above rotated the token: keep the new one, the old one is spent.
    return { kind: "kept", token: (await scratch.getRefreshToken()) ?? refreshToken };
  }
}

/** Best-effort flush of every queued revoke. Safe to call often (app start, after login). */
export async function flushPendingRevokes(
  store: IPendingRevokeStore,
  opts: { baseUrl?: string; revoke?: typeof revokeWithRefreshToken } = {},
): Promise<{ revoked: number; dropped: number; kept: number }> {
  const revoke = opts.revoke ?? revokeWithRefreshToken;
  const result = { revoked: 0, dropped: 0, kept: 0 };
  for (const token of await store.list()) {
    let outcome: RevokeOutcome;
    try {
      outcome = await revoke(token, { baseUrl: opts.baseUrl });
    } catch {
      outcome = { kind: "kept", token };
    }
    if (outcome.kind === "kept") {
      if (outcome.token !== token) {
        await store.remove(token);
        await store.add(outcome.token);
      }
      result.kept++;
      continue;
    }
    await store.remove(token);
    if (outcome.kind === "revoked") result.revoked++;
    else result.dropped++;
  }
  return result;
}
