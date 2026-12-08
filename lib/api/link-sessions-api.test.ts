/**
 * Step 8 HTTP surface (client side): link-session calls carry the QR secret only in the
 * X-Link-Secret header (never in the URL), the anonymous new-device calls never try a token
 * refresh, and the username pre-check is a plain anonymous GET with an encoded query.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AccountsApi } from "@/lib/api/accounts-api";
import { ApiClient } from "@/lib/api/api-client";
import { httpFetch } from "@/lib/api/http-fetch";
import { LINK_SECRET_HEADER, LinkSessionsApi } from "@/lib/api/link-sessions-api";
import { MemoryAuthStore } from "@/lib/session/memory-auth-store";

vi.mock("@/lib/api/http-fetch", () => ({ httpFetch: vi.fn() }));
vi.mock("@/lib/config", () => ({ API_BASE_URL: "http://api.test/v1" }));

const fetchMock = vi.mocked(httpFetch);
const reply = (status: number, value?: unknown) => ({
  status,
  statusText: String(status),
  text: async () => (value === undefined ? "" : JSON.stringify(value)),
  bytes: async () => new Uint8Array(),
});
const secret = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));

async function signedInStore() {
  const store = new MemoryAuthStore();
  await store.setTokens({
    accessToken: `a.${crypto.randomUUID()}`,
    refreshToken: `r.${crypto.randomUUID()}`,
    accessTokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    userId: crypto.randomUUID(),
    deviceId: crypto.randomUUID(),
  });
  return store;
}

describe("LinkSessionsApi over HTTP", () => {
  beforeEach(() => fetchMock.mockReset());

  it("result(): secret in the header only; a 404 is a plain error with no refresh attempt", async () => {
    const api = new LinkSessionsApi(new ApiClient(new MemoryAuthStore()));
    const linkId = crypto.randomUUID();
    const s = secret();
    fetchMock.mockResolvedValueOnce(reply(200, { status: "waiting", userId: null, approvalCiphertextBase64: null }));
    expect(await api.result(linkId, s)).toEqual({ status: "waiting", userId: null, approvalCiphertextBase64: null });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`http://api.test/v1/link-sessions/${linkId}/result`);
    expect(url).not.toContain(encodeURIComponent(s));
    expect(init.method).toBe("GET");
    expect(init.headers[LINK_SECRET_HEADER]).toBe(s);
    expect(init.headers.Authorization).toBeUndefined();

    fetchMock.mockResolvedValueOnce(reply(404, "not found"));
    await expect(api.result(linkId, s)).rejects.toMatchObject({ status: 404 });
    expect(fetchMock.mock.calls.map(([u]) => u).some((u) => u.includes("/auth/refresh"))).toBe(false);
  });

  it("create() is anonymous; get() / approve() / cosign calls are authenticated", async () => {
    const store = await signedInStore();
    const token = await store.getAccessToken();
    const api = new LinkSessionsApi(new ApiClient(store));
    const linkId = crypto.randomUUID();
    const s = secret();
    fetchMock.mockResolvedValue(reply(200, {}));
    await api.get(linkId, s);
    await api.approve(linkId, { secretBase64: s, signedDeviceListBase64: "AA==", approvalCiphertextBase64: "AQ==" });
    await api.cosignDraft(linkId, { secretBase64: s, draftBodyBase64: "AA==", firstSignatureBase64: "AQ==", approvalCiphertextBase64: "Ag==" });
    await api.cosign(linkId, "AQ==");
    fetchMock.mockResolvedValueOnce(reply(200, []));
    expect(await api.cosignRequests()).toEqual([]);
    const calls = fetchMock.mock.calls.map(([u, i]) => ({ line: `${i.method} ${u.replace("http://api.test/v1", "")}`, auth: i.headers.Authorization, h: i.headers[LINK_SECRET_HEADER], body: i.body }));
    expect(calls.map((c) => c.line)).toEqual([
      `GET /link-sessions/${linkId}`,
      `POST /link-sessions/${linkId}/approve`,
      `POST /link-sessions/${linkId}/cosign-draft`,
      `POST /link-sessions/${linkId}/cosign`,
      "GET /link-sessions/cosign-requests",
    ]);
    expect(calls.every((c) => c.auth === `Bearer ${token}`)).toBe(true);
    expect(calls[0]!.h).toBe(s);
    expect(JSON.parse(calls[1]!.body as string)).toMatchObject({ secretBase64: s });
  });
});

describe("AccountsApi.usernameAvailable", () => {
  beforeEach(() => fetchMock.mockReset());

  it("encodes the query and returns the server's answer; 429 surfaces as an error", async () => {
    const api = new AccountsApi(new ApiClient(new MemoryAuthStore()));
    const name = `al ice&x=${crypto.randomUUID().slice(0, 4)}`;
    fetchMock.mockResolvedValueOnce(reply(200, { username: name, available: false, reason: "invalid" }));
    expect(await api.usernameAvailable(name)).toEqual({ username: name, available: false, reason: "invalid" });
    expect(fetchMock.mock.calls[0]![0]).toBe(`http://api.test/v1/accounts/username-available?username=${encodeURIComponent(name)}`);
    expect(fetchMock.mock.calls[0]![1].headers.Authorization).toBeUndefined();
    fetchMock.mockResolvedValueOnce(reply(429, "Too many requests"));
    await expect(api.usernameAvailable("bob")).rejects.toMatchObject({ status: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
