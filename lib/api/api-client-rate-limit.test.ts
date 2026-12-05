import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api/http-fetch", () => ({ httpFetch: vi.fn() }));
vi.mock("@/lib/config", () => ({ API_BASE_URL: "http://default.test/v1" }));

import { ApiClient, ApiError } from "@/lib/api/api-client";
import { AuthApi } from "@/lib/api/auth-api";
import { httpFetch } from "@/lib/api/http-fetch";
import { MemoryAuthStore } from "@/lib/session/memory-auth-store";

const fetchMock = vi.mocked(httpFetch);
const res = (status: number, body = "") => ({
  status,
  statusText: "x",
  text: async () => body,
  bytes: async () => new Uint8Array(),
});

async function signedIn() {
  const store = new MemoryAuthStore();
  await store.setTokens({
    accessToken: `a.${crypto.randomUUID()}`,
    refreshToken: `r.${crypto.randomUUID()}`,
    accessTokenExpiresAt: new Date(Date.now() + 900_000).toISOString(),
    userId: crypto.randomUUID(),
    deviceId: crypto.randomUUID(),
  });
  return store;
}

describe("ApiClient — per-caller rate limits (BUG-02) and base URL", () => {
  beforeEach(() => fetchMock.mockReset());

  it("a 429 is surfaced as ApiError(429): no refresh, no sign-out", async () => {
    const store = await signedIn();
    const before = await store.getAccessToken();
    const expired = vi.fn();
    store.onSessionExpired(expired);
    fetchMock.mockResolvedValueOnce(res(429, "Too Many Requests") as never);

    const client = new ApiClient(store);
    const err = await client.post("/messages", { x: 1 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(429);
    expect(fetchMock).toHaveBeenCalledTimes(1); // no /auth/refresh attempt
    expect(await store.getAccessToken()).toBe(before);
    expect(expired).not.toHaveBeenCalled();
  });

  it("two clients with their own sessions send their own bearer (independent server buckets)", async () => {
    const [s1, s2] = [await signedIn(), await signedIn()];
    fetchMock.mockResolvedValue(res(200, "[]") as never);
    await new ApiClient(s1).get("/users/search?q=a");
    await new ApiClient(s2).get("/users/search?q=a");
    const auths = fetchMock.mock.calls.map((c) => (c[1]!.headers as Record<string, string>).Authorization);
    expect(auths).toEqual([`Bearer ${await s1.getAccessToken()}`, `Bearer ${await s2.getAccessToken()}`]);
  });

  it("uses the injected base URL (default otherwise)", async () => {
    const store = await signedIn();
    fetchMock.mockResolvedValue(res(200, "{}") as never);
    await new ApiClient(store, "http://other.test/v1").get("/devices/me");
    await new ApiClient(store).get("/devices/me");
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
      "http://other.test/v1/devices/me",
      "http://default.test/v1/devices/me",
    ]);
  });

  it("AuthApi.logout POSTs /auth/logout with the bearer and accepts 204", async () => {
    const store = await signedIn();
    fetchMock.mockResolvedValueOnce(res(204) as never);
    await expect(new AuthApi(new ApiClient(store)).logout()).resolves.toBeUndefined();
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("http://default.test/v1/auth/logout");
    expect(init!.method).toBe("POST");
    expect((init!.headers as Record<string, string>).Authorization).toBe(`Bearer ${await store.getAccessToken()}`);
  });
});
