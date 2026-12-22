/**
 * P2-15: the SignalR client carries the app version on /hubs/* (header + ?client_version=) and opens the
 * update gate instead of retrying when the hub answers 426.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const withUrl = vi.fn();
const start = vi.fn(async (): Promise<void> => undefined);
const stop = vi.fn(async () => undefined);

vi.mock("@microsoft/signalr", () => {
  class HubConnectionBuilder {
    withUrl(url: string, opts: unknown) {
      withUrl(url, opts);
      return this;
    }
    withAutomaticReconnect() {
      return this;
    }
    configureLogging() {
      return this;
    }
    build() {
      return { state: 1, start, stop, on: vi.fn(), onreconnecting: vi.fn(), onreconnected: vi.fn(), onclose: vi.fn() };
    }
  }
  return {
    HubConnectionBuilder,
    HubConnectionState: { Connected: 1, Disconnected: 0 },
    LogLevel: { None: 0 },
    HttpTransportType: { WebSockets: 1 },
  };
});

vi.mock("@/lib/config", () => ({
  SIGNALR_HUB_URL: "https://api.test/hubs/messages?tenant=a%20b",
  CLIENT_VERSION: "0.4.0",
  CLIENT_VERSION_HEADER: "X-Gdot-Client",
}));

vi.mock("@/lib/servers/runtime", () => ({ beforeRequest: vi.fn(), pinErrorFor: vi.fn(() => null) }));

import { SignalRClient, isUpgradeRequiredError, withClientVersionQuery } from "@/lib/api/signalr-client";
import { getAppGateState, resetAppGateForTests } from "@/lib/app-gate/app-gate";
import type { AuthStore } from "@/lib/session/auth-store";

const auth = (): AuthStore => ({ getAccessToken: async () => "tok." + crypto.randomUUID() }) as unknown as AuthStore;

describe("withClientVersionQuery", () => {
  it("appends to a bare URL and preserves existing params and fragments", () => {
    expect(withClientVersionQuery("https://h/hubs/notify", "0.4.0")).toBe("https://h/hubs/notify?client_version=0.4.0");
    expect(withClientVersionQuery("https://h/hubs/m?x=1&y=2", "0.4.0")).toBe("https://h/hubs/m?x=1&y=2&client_version=0.4.0");
    expect(withClientVersionQuery("https://h/hubs/m?x=1#frag", "0.4.0")).toBe("https://h/hubs/m?x=1&client_version=0.4.0#frag");
  });
  it("replaces a stale client_version instead of duplicating it and encodes the value", () => {
    expect(withClientVersionQuery("https://h/hubs/m?client_version=0.1.0&x=1", "0.4.0+b 1")).toBe(
      "https://h/hubs/m?x=1&client_version=0.4.0%2Bb%201",
    );
  });
});

describe("isUpgradeRequiredError", () => {
  it("recognises HttpError(426) and 426 messages only", () => {
    expect(isUpgradeRequiredError({ statusCode: 426, message: "x" })).toBe(true);
    expect(isUpgradeRequiredError(new Error("Failed to complete negotiation with the server: Error: : Status code '426'"))).toBe(true);
    expect(isUpgradeRequiredError(new Error("UPGRADE_REQUIRED"))).toBe(true);
    expect(isUpgradeRequiredError({ statusCode: 401 })).toBe(false);
    expect(isUpgradeRequiredError(new Error("Status code '4260'"))).toBe(false);
    expect(isUpgradeRequiredError(null)).toBe(false);
  });
});

describe("SignalRClient version gate", () => {
  beforeEach(() => {
    resetAppGateForTests();
    withUrl.mockClear();
    start.mockReset();
    start.mockResolvedValue(undefined);
  });

  it("sends X-Gdot-Client and client_version on the hub URL", async () => {
    const client = new SignalRClient(auth());
    await client.connect();
    const [url, opts] = withUrl.mock.calls[0]! as [string, { headers?: Record<string, string> }];
    expect(url).toBe("https://api.test/hubs/messages?tenant=a%20b&client_version=0.4.0");
    expect(opts.headers).toEqual({ "X-Gdot-Client": "0.4.0" });
    expect(getAppGateState()).toEqual({ kind: "OK" });
  });

  it("a 426 on start opens the update gate and stops retrying", async () => {
    start.mockRejectedValueOnce(Object.assign(new Error("Status code '426'"), { statusCode: 426 }));
    const client = new SignalRClient(auth());
    const states: boolean[] = [];
    client.setConnectionHandler((c) => states.push(c));
    await client.connect();
    expect(getAppGateState().kind).toBe("UPGRADE_REQUIRED");
    expect(states.at(-1)).toBe(false);
    expect(stop).toHaveBeenCalled();
  });

  it("other start failures do not open the update gate", async () => {
    start.mockRejectedValueOnce(Object.assign(new Error("Status code '401'"), { statusCode: 401 }));
    await new SignalRClient(auth()).connect();
    expect(getAppGateState()).toEqual({ kind: "OK" });
  });
});
