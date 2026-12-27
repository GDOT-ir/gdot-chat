/**
 * Regression: a release APK built with a bare origin (no /v1) in EXPO_PUBLIC_API_URL made every
 * /v1/* API call (e.g. GET /accounts/username-available) hit a 404 "Could not check the username".
 * The resolved API base must always end in exactly one /v1, and /v1/server/info must never be
 * requested as /v1/v1/server/info.
 */
import { describe, expect, it, vi } from "vitest";

import { checkServerMinVersion } from "@/lib/app-gate/server-min-version";
import { ensureApiVersionPath, resolveApiBaseUrl } from "@/lib/config/api-base-url";
import { apiBaseUrlOf, normalizeBaseUrl } from "@/lib/servers/profile-types";
import { fetchServerInfo, serverInfoUrl } from "@/lib/servers/server-info";

const ORIGIN = "https://srv-" + crypto.randomUUID().slice(0, 8) + ".fixture.test";

const resolve = (url: string) => resolveApiBaseUrl({ EXPO_PUBLIC_API_URL: url }, null);

describe("resolveApiBaseUrl always ends in exactly one /v1", () => {
  it.each([
    [ORIGIN, ORIGIN + "/v1"],
    [ORIGIN + "/", ORIGIN + "/v1"],
    [ORIGIN + "///", ORIGIN + "/v1"],
    ["  " + ORIGIN + "  ", ORIGIN + "/v1"],
    [ORIGIN + "/v1", ORIGIN + "/v1"],
    [ORIGIN + "/v1/", ORIGIN + "/v1"],
    [ORIGIN + "/V1", ORIGIN + "/v1"],
    [ORIGIN + "/v1/v1", ORIGIN + "/v1"],
    [ORIGIN + "/v1/v1/", ORIGIN + "/v1"],
    ["http://127.0.0.1:5066", "http://127.0.0.1:5066/v1"],
    ["http://127.0.0.1:5066/", "http://127.0.0.1:5066/v1"],
    ["http://10.0.2.2:5066/v1", "http://10.0.2.2:5066/v1"],
    [ORIGIN + "/chat", ORIGIN + "/chat/v1"],
    [ORIGIN + "/chat/", ORIGIN + "/chat/v1"],
    [ORIGIN + "/chat/v1/", ORIGIN + "/chat/v1"],
    [ORIGIN + "/v1beta", ORIGIN + "/v1beta/v1"],
  ])("%s -> %s", (input, expected) => {
    expect(resolve(input)).toBe(expected);
    expect(resolve(input)).not.toContain("/v1/v1");
  });

  it("normalizes the expo extra fallback the same way", () => {
    expect(resolveApiBaseUrl({ EXPO_PUBLIC_API_URL: "" }, ORIGIN + "/")).toBe(ORIGIN + "/v1");
  });

  it("is idempotent", () => {
    for (const input of [ORIGIN, ORIGIN + "/", ORIGIN + "/v1", ORIGIN + "/chat"]) {
      const once = ensureApiVersionPath(input);
      expect(ensureApiVersionPath(once)).toBe(once);
    }
  });
});

describe("request URLs built from the resolved API base", () => {
  it.each([ORIGIN, ORIGIN + "/", ORIGIN + "/v1", ORIGIN + "/v1/"])(
    "username check hits /v1/accounts/username-available (configured %s)",
    (configured) => {
      const base = resolve(configured);
      const username = "user-" + crypto.randomUUID().slice(0, 8);
      const url = base + `/accounts/username-available?username=${encodeURIComponent(username)}`;
      expect(url).toBe(`${ORIGIN}/v1/accounts/username-available?username=${username}`);
    },
  );

  it.each([ORIGIN, ORIGIN + "/", ORIGIN + "/v1", ORIGIN + "/v1/"])(
    "startup min-version check hits /v1/server/info (configured %s)",
    async (configured) => {
      const fetchFn = vi.fn(async () => ({ status: 200, text: async () => JSON.stringify({ minClientVersion: "0.1.0" }) }));
      await checkServerMinVersion({ baseUrl: resolve(configured), clientVersion: "0.4.0", fetchFn });
      expect(fetchFn).toHaveBeenCalledWith(ORIGIN + "/v1/server/info");
    },
  );

  it.each([ORIGIN, ORIGIN + "/", ORIGIN + "/v1", ORIGIN + "/v1/"])(
    "fetchServerInfo hits /v1/server/info (given %s)",
    async (given) => {
      const info = {
        serverId: crypto.randomUUID(),
        name: "Fixture",
        minClientVersion: null,
        ktPublicKey: null,
        loginOrigin: "gdot-chat",
        pinRotations: [],
        caPins: [],
      };
      const fetchFn = vi.fn(async () => ({ status: 200, text: async () => JSON.stringify(info) }));
      await fetchServerInfo(given, fetchFn);
      expect(fetchFn).toHaveBeenCalledWith(ORIGIN + "/v1/server/info");
    },
  );

  it("serverInfoUrl never doubles /v1", () => {
    expect(serverInfoUrl(ORIGIN)).toBe(ORIGIN + "/v1/server/info");
    expect(serverInfoUrl(ORIGIN + "/v1/")).toBe(ORIGIN + "/v1/server/info");
  });
});

describe("Use another server (manual entry)", () => {
  it.each([ORIGIN, ORIGIN + "/", ORIGIN + "/v1", ORIGIN + "/v1/"])(
    "entering %s stores the origin and yields an API base ending in /v1",
    (entered) => {
      const stored = normalizeBaseUrl(entered);
      expect(stored).toBe(ORIGIN);
      const apiBase = apiBaseUrlOf({ baseUrl: stored });
      expect(apiBase).toBe(ORIGIN + "/v1");
      expect(apiBase + "/accounts/username-available").toBe(ORIGIN + "/v1/accounts/username-available");
      expect(serverInfoUrl(stored)).toBe(ORIGIN + "/v1/server/info");
    },
  );

  it("the default profile origin derived from a bare build URL is unchanged", () => {
    expect(normalizeBaseUrl(resolve(ORIGIN))).toBe(ORIGIN);
    expect(normalizeBaseUrl(resolve(ORIGIN + "/v1"))).toBe(ORIGIN);
  });
});
