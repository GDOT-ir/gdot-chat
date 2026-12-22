import type { AuthResult } from "@/lib/api/api-types";
import { AuthStore, isOfflineToken } from "@/lib/session/auth-store";

/**
 * AuthStore that keeps tokens in memory only (never SecureStore). Used to replay a queued
 * logout with an old refresh token without touching the signed-in session, and by tests.
 */
export class MemoryAuthStore extends AuthStore {
  private auth: AuthResult | null = null;
  private notifyToken: string | null = null;
  private notifyTokenExpiresAt: string | null = null;

  override async unlock(_passphrase: string | Uint8Array) {
    // No-op in memory-only store.
  }
  override lock() {
    // No-op in memory-only store.
  }
  override isUnlocked() {
    return true;
  }
  override async getAccessToken() {
    return this.auth?.accessToken ?? null;
  }
  override async getRefreshToken() {
    return this.auth?.refreshToken ?? null;
  }
  override async getAccessTokenExpiresAt() {
    return this.auth?.accessTokenExpiresAt ?? null;
  }
  override async getNotifyToken() {
    return this.notifyToken ?? this.auth?.notifyToken ?? null;
  }
  override async getNotifyTokenExpiresAt() {
    return this.notifyTokenExpiresAt ?? this.auth?.notifyTokenExpiresAt ?? null;
  }
  override async setNotifyToken(token: string, expiresAt?: string | null) {
    this.notifyToken = token;
    this.notifyTokenExpiresAt = expiresAt ?? null;
  }
  override async getDeviceId() {
    return this.auth?.deviceId ?? null;
  }
  override async getUserId() {
    return this.auth?.userId ?? null;
  }
  override async setTokens(auth: AuthResult) {
    this.auth = { ...auth };
    if (auth.notifyToken) {
      this.notifyToken = auth.notifyToken;
      this.notifyTokenExpiresAt = auth.notifyTokenExpiresAt ?? null;
    }
  }
  override async clear() {
    this.auth = null;
    this.notifyToken = null;
    this.notifyTokenExpiresAt = null;
  }
  override async isLoggedIn() {
    const token = this.auth?.accessToken ?? null;
    return token !== null && !isOfflineToken(token);
  }
  override async hasOfflineTokens() {
    return isOfflineToken(this.auth?.accessToken);
  }
}
