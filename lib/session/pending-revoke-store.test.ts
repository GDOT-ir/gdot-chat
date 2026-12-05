import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api/http-fetch", () => ({ httpFetch: vi.fn() }));
vi.mock("@/lib/config", () => ({ API_BASE_URL: "http://default.test/v1" }));

import * as SecureStore from "expo-secure-store";

import { httpFetch } from "@/lib/api/http-fetch";
import {
  flushPendingRevokes,
  MemoryPendingRevokeStore,
  PENDING_REVOKE_KEY,
  revokeWithRefreshToken,
  SecureStorePendingRevokeStore,
  type RevokeOutcome,
} from "@/lib/session/pending-revoke-store";

const fetchMock = vi.mocked(httpFetch);
const stub = SecureStore as typeof SecureStore & { __resetSecureStoreStub(): void };
const tok = () => `r.${crypto.randomUUID()}`;

function res(status: number, body = "") {
  return { status, statusText: "x", text: async () => body, bytes: async () => new Uint8Array() };
}
function authJson(refreshToken = tok()) {
  return JSON.stringify({
    accessToken: `a.${crypto.randomUUID()}`,
    refreshToken,
    accessTokenExpiresAt: new Date(Date.now() + 900_000).toISOString(),
    userId: crypto.randomUUID(),
    deviceId: crypto.randomUUID(),
  });
}

describe("SecureStorePendingRevokeStore", () => {
  beforeEach(() => stub.__resetSecureStoreStub());

  it("adds, dedupes, removes, and deletes the key when empty", async () => {
    const store = new SecureStorePendingRevokeStore();
    const [a, b] = [tok(), tok()];
    await store.add(a);
    await store.add(b);
    await store.add(a);
    expect(await store.list()).toEqual([b, a]);
    await store.remove(b);
    await store.remove(a);
    expect(await store.list()).toEqual([]);
    expect(await SecureStore.getItemAsync(PENDING_REVOKE_KEY)).toBeNull();
  });

  it("keeps at most 5 tokens (newest win) and survives garbage", async () => {
    const store = new SecureStorePendingRevokeStore();
    const tokens = Array.from({ length: 7 }, tok);
    for (const t of tokens) await store.add(t);
    expect(await store.list()).toEqual(tokens.slice(-5));
    await SecureStore.setItemAsync(PENDING_REVOKE_KEY, "{not json");
    expect(await store.list()).toEqual([]);
  });
});

describe("flushPendingRevokes", () => {
  it("removes revoked and dead tokens, keeps unreachable ones, swaps rotated ones", async () => {
    const store = new MemoryPendingRevokeStore();
    const [ok, dead, offline, rotated, throws] = [tok(), tok(), tok(), tok(), tok()];
    const replacement = tok();
    for (const t of [ok, dead, offline, rotated, throws]) await store.add(t);
    const outcomes: Record<string, RevokeOutcome> = {
      [ok]: { kind: "revoked" },
      [dead]: { kind: "already-dead" },
      [offline]: { kind: "kept", token: offline },
      [rotated]: { kind: "kept", token: replacement },
    };
    const result = await flushPendingRevokes(store, {
      revoke: async (t) => {
        if (t === throws) throw new Error("boom");
        return outcomes[t]!;
      },
    });
    expect(result).toEqual({ revoked: 1, dropped: 1, kept: 3 });
    expect((await store.list()).sort()).toEqual([offline, throws, replacement].sort());
  });
});

describe("revokeWithRefreshToken (HTTP)", () => {
  beforeEach(() => fetchMock.mockReset());

  it("refreshes the old token in a scratch session, then logs that device out", async () => {
    const old = tok();
    fetchMock
      .mockResolvedValueOnce(res(200, authJson()) as never)
      .mockResolvedValueOnce(res(204) as never);
    const outcome = await revokeWithRefreshToken(old, { baseUrl: "http://api.example/v1" });
    expect(outcome).toEqual({ kind: "revoked" });
    const [refreshCall, logoutCall] = fetchMock.mock.calls;
    expect(refreshCall![0]).toBe("http://api.example/v1/auth/refresh");
    expect(JSON.parse(String(refreshCall![1]!.body))).toEqual({ refreshToken: old });
    expect(logoutCall![0]).toBe("http://api.example/v1/auth/logout");
    expect((logoutCall![1]!.headers as Record<string, string>).Authorization).toMatch(/^Bearer a\./);
  });

  it("a token the server rejects is already dead", async () => {
    fetchMock.mockResolvedValueOnce(res(401, "nope") as never);
    expect(await revokeWithRefreshToken(tok())).toEqual({ kind: "already-dead" });
  });

  it("network failure keeps the token for later", async () => {
    const old = tok();
    fetchMock.mockRejectedValueOnce(new TypeError("Network request failed"));
    expect(await revokeWithRefreshToken(old)).toEqual({ kind: "kept", token: old });
  });

  it("if logout fails after the refresh rotated the token, the rotated token is kept", async () => {
    const rotated = tok();
    fetchMock
      .mockResolvedValueOnce(res(200, authJson(rotated)) as never)
      .mockRejectedValueOnce(new TypeError("Network request failed"));
    expect(await revokeWithRefreshToken(tok())).toEqual({ kind: "kept", token: rotated });
  });
});
