import type { AuthResult } from "@/lib/api/api-types";
import { AuthStore } from "@/lib/session/auth-store";

/**
 * AuthStore that keeps tokens in memory only (never SecureStore). Used to replay a queued
 * logout with an old refresh token without touching the signed-in session, and by tests.
 */
export class MemoryAuthStore extends AuthStore {
  private auth: AuthResult | null = null;

  override async getAccessToken() {
    return this.auth?.accessToken ?? null;
  }
  override async getRefreshToken() {
    return this.auth?.refreshToken ?? null;
  }
  override async getAccessTokenExpiresAt() {
    return this.auth?.accessTokenExpiresAt ?? null;
  }
  override async getDeviceId() {
    return this.auth?.deviceId ?? null;
  }
  override async getUserId() {
    return this.auth?.userId ?? null;
  }
  override async setTokens(auth: AuthResult) {
    this.auth = { ...auth };
  }
  override async clear() {
    this.auth = null;
  }
}
