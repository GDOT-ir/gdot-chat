import { beforeEach, describe, expect, it, vi } from "vitest";

import { httpFetch } from "@/lib/api/http-fetch";
import { ApiClient } from "@/lib/api/api-client";
import { AuthApi } from "@/lib/api/auth-api";
import { MemoryAuthStore } from "@/lib/session/memory-auth-store";

vi.mock("@/lib/api/http-fetch", () => ({
  httpFetch: vi.fn(),
}));

vi.mock("@/lib/config", () => ({
  API_BASE_URL: "http://api.test/v1",
}));

const httpFetchMock = vi.mocked(httpFetch);

function json(status: number, value: unknown) {
  return { status, statusText: String(status), text: async () => JSON.stringify(value), bytes: async () => new Uint8Array() };
}

describe("ApiClient + AuthApi E2E (challenge login, no password endpoints)", () => {
  beforeEach(() => httpFetchMock.mockReset());

  it("challenge + verify round-trip; /auth/* calls never trigger a refresh", async () => {
    const store = new MemoryAuthStore();
    const api = new AuthApi(new ApiClient(store));
    const deviceId = crypto.randomUUID();
    const challenge = { challengeId: crypto.randomUUID(), nonceBase64: "AA==", issuedAtMs: Date.now(), expiresAtMs: Date.now() + 1, origin: "gdot-chat" };
    httpFetchMock.mockResolvedValueOnce(json(200, challenge));
    expect(await api.createChallenge(deviceId)).toEqual(challenge);
    const tokens = {
      accessToken: `a.${crypto.randomUUID()}`,
      refreshToken: `r.${crypto.randomUUID()}`,
      accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      userId: crypto.randomUUID(),
      deviceId,
    };
    httpFetchMock.mockResolvedValueOnce(json(200, tokens));
    const result = await api.verifyChallenge({ challengeId: challenge.challengeId, deviceId, nonceBase64: "AA==", identitySignatureBase64: "AQ==", dskSignatureBase64: "Ag==" });
    expect(result).toEqual(tokens);
    expect(httpFetchMock.mock.calls.map(([u, i]) => `${i.method} ${u}`)).toEqual([
      "POST http://api.test/v1/auth/challenge",
      "POST http://api.test/v1/auth/verify",
    ]);
    // A 401 from /auth/verify is a plain error (no refresh / re-login loop).
    httpFetchMock.mockResolvedValueOnce(json(401, "Unauthorized"));
    await expect(api.verifyChallenge({ challengeId: "x", deviceId, nonceBase64: "AA==", identitySignatureBase64: "", dskSignatureBase64: "" })).rejects.toMatchObject({ status: 401 });
    expect(httpFetchMock).toHaveBeenCalledTimes(3);
  });

  it("the AuthApi has no password calls left", () => {
    const api = new AuthApi(new ApiClient(new MemoryAuthStore())) as unknown as Record<string, unknown>;
    for (const gone of ["register", "login", "loginNewDevice", "redeemDeviceLink"]) expect(api[gone]).toBeUndefined();
  });
});
