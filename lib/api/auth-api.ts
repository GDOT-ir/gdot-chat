import type { ApiClient } from "./api-client";
import type { AuthResult, NotifyTokenResult } from "./api-types";

/** Phase 1 step 6 (SEC-08): single-use login challenge for one device. */
export type LoginChallenge = {
  challengeId: string;
  nonceBase64: string;
  issuedAtMs: number;
  expiresAtMs: number;
  origin: string;
};

export type VerifyChallengeRequest = {
  challengeId: string;
  deviceId: string;
  nonceBase64: string;
  identitySignatureBase64: string;
  dskSignatureBase64: string;
};

/**
 * Session endpoints. Since Phase 1 step 7 there is no password: accounts are created with a
 * MIK-signed device list (AccountsApi) and devices log in with the challenge-response login.
 */
export class AuthApi {
  constructor(private readonly client: ApiClient) {}

  /**
   * SEC-04: revoke this device server-side (refresh-token family, device, live SignalR connections).
   * Idempotent from the user's point of view; 401 means the session was already dead.
   */
  logout(): Promise<void> {
    return this.client.post<void>("/auth/logout");
  }

  /** Ask for a login challenge for one device. */
  createChallenge(deviceId: string): Promise<LoginChallenge> {
    return this.client.post<LoginChallenge>("/auth/challenge", { deviceId });
  }

  /** Tokens for a challenge signed with the identity key AND the hardware DSK. */
  verifyChallenge(body: VerifyChallengeRequest): Promise<AuthResult> {
    return this.client.post<AuthResult>("/auth/verify", body);
  }

  refresh(refreshToken: string): Promise<AuthResult> {
    return this.client.post<AuthResult>("/auth/refresh", { refreshToken });
  }

  /** N4-09 Option 3: mint a fresh narrow-scope (notify-only) token using a full-session JWT. */
  issueNotifyToken(): Promise<NotifyTokenResult> {
    return this.client.post<NotifyTokenResult>("/auth/notify-token");
  }
}
