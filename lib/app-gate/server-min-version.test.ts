/** P2-15: offline-safe startup minimum-version check against GET /v1/server/info. */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { getAppGateState, resetAppGateForTests } from "@/lib/app-gate/app-gate";
import {
  checkServerMinVersion,
  checkServerMinVersionOnce,
  resetServerMinVersionCheckForTests,
  type MinVersionFetch,
} from "@/lib/app-gate/server-min-version";

const BASE = "https://srv-" + crypto.randomUUID().slice(0, 8) + ".test";
const ok = (body: unknown, status = 200): MinVersionFetch =>
  vi.fn(async () => ({ status, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) }));

beforeEach(() => {
  resetAppGateForTests();
  resetServerMinVersionCheckForTests();
});

describe("checkServerMinVersion", () => {
  it("opens the update gate when the server needs a newer app", async () => {
    const fetchFn = ok({ serverId: "x", minClientVersion: "0.5.0" });
    await expect(checkServerMinVersion({ baseUrl: BASE + "/", clientVersion: "0.4.0", fetchFn })).resolves.toBe("0.5.0");
    expect(fetchFn).toHaveBeenCalledWith(BASE + "/v1/server/info");
    expect(getAppGateState()).toEqual({ kind: "UPGRADE_REQUIRED", minVersion: "0.5.0" });
  });

  it.each(["0.4.0", "0.3.0", "0.4.0-beta.1"])("does nothing when min %s <= the app version", async (min) => {
    await expect(checkServerMinVersion({ baseUrl: BASE, clientVersion: "0.4.0", fetchFn: ok({ minClientVersion: min }) })).resolves.toBeNull();
    expect(getAppGateState()).toEqual({ kind: "OK" });
  });

  it.each<[string, MinVersionFetch]>([
    ["offline", vi.fn(async () => { throw new TypeError("Network request failed"); })],
    ["5xx", ok({ minClientVersion: "9.0.0" }, 503)],
    ["404", ok("nope", 404)],
    ["non-JSON", ok("<html>")],
    ["null body", ok("null")],
    ["missing field", ok({ serverId: "x" })],
    ["non-string field", ok({ minClientVersion: 5 })],
    ["malformed version", ok({ minClientVersion: "banana" })],
    ["body read failure", vi.fn(async () => ({ status: 200, text: async () => { throw new Error("aborted"); } }))],
  ])("fails silently (%s)", async (_label, fetchFn) => {
    await expect(checkServerMinVersion({ baseUrl: BASE, clientVersion: "0.4.0", fetchFn })).resolves.toBeNull();
    expect(getAppGateState()).toEqual({ kind: "OK" });
  });

  it("does nothing without a configured server URL", async () => {
    const fetchFn = ok({ minClientVersion: "9.0.0" });
    await expect(checkServerMinVersion({ baseUrl: "", clientVersion: "0.4.0", fetchFn })).resolves.toBeNull();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("runs at most once per launch", async () => {
    const fetchFn = ok({ minClientVersion: "0.4.0" });
    await checkServerMinVersionOnce({ baseUrl: BASE, clientVersion: "0.4.0", fetchFn });
    await checkServerMinVersionOnce({ baseUrl: BASE, clientVersion: "0.4.0", fetchFn });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});
