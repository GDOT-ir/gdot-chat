import { describe, expect, it, vi } from "vitest";

import {
  buildSentryEventPayload,
  createCrashReporter,
  parseGlitchTipDsn,
  type CrashStorageAdapter,
} from "./crash-reporter";

function makeMemoryStorage(): CrashStorageAdapter {
  const map = new Map<string, string>();
  return {
    async getItem(key: string) {
      return map.get(key) ?? null;
    },
    async setItem(key: string, value: string) {
      map.set(key, value);
    },
    async removeItem(key: string) {
      map.delete(key);
    },
  };
}

describe("crash-reporter", () => {
  it("parses valid HTTPS GlitchTip DSNs and rejects insecure or malformed DSNs", () => {
    const valid = parseGlitchTipDsn("https://abc123key@crash.example.com/42");
    expect(valid).toEqual({
      publicKey: "abc123key",
      host: "crash.example.com",
      projectId: "42",
      storeUrl: "https://crash.example.com/api/42/store/",
    });

    expect(parseGlitchTipDsn("http://abc123key@crash.example.com/42")).toBeNull();
    expect(parseGlitchTipDsn("https://crash.example.com/42")).toBeNull();
    expect(parseGlitchTipDsn("https://abc@crash.example.com/notanumber")).toBeNull();
    expect(parseGlitchTipDsn("not-a-url")).toBeNull();
    expect(parseGlitchTipDsn("")).toBeNull();
  });

  it("maintains a scrubbed local ring buffer capped at 20 entries and exports/clears cleanly", async () => {
    const storage = makeMemoryStorage();
    const fetchMock = vi.fn();
    const reporter = createCrashReporter({
      storage,
      fetchImpl: fetchMock as unknown as typeof fetch,
      getOptIn: () => false,
      getDsn: () => "https://key@crash.example.com/1",
      appVersion: "0.4.0",
      platform: "android",
    });

    for (let i = 0; i < 25; i++) {
      await reporter.recordCrash(
        new Error(`Crash #${i} for user${i}@example.com`),
        { source: "manual" },
      );
    }

    const reports = await reporter.getCrashReports();
    expect(reports).toHaveLength(20);
    // Most recent first
    expect(reports[0].message).toBe("Crash #24 for [REDACTED_EMAIL]");
    expect(reports[19].message).toBe("Crash #5 for [REDACTED_EMAIL]");
    // Opt-in is OFF so fetch was never called
    expect(fetchMock).not.toHaveBeenCalled();

    const exported = JSON.parse(await reporter.exportCrashReportsJson());
    expect(exported.count).toBe(20);
    expect(exported.appVersion).toBe("0.4.0");
    expect(exported.platform).toBe("android");

    await reporter.clearCrashReports();
    expect(await reporter.getCrashReports()).toHaveLength(0);
  });

  it("sends a scrubbed Sentry-compatible event to GlitchTip only when opted in with a valid HTTPS DSN", async () => {
    const storage = makeMemoryStorage();
    const fetchMock = vi.fn<typeof fetch>(async () => new Response("{}", { status: 200 }));
    const reporter = createCrashReporter({
      storage,
      fetchImpl: fetchMock as unknown as typeof fetch,
      getOptIn: () => true,
      getDsn: () => "https://pubKey99@crash.example.com/7",
      appVersion: "0.4.0",
      platform: "ios",
    });

    const report = await reporter.recordCrash(
      new TypeError("Cannot read property of alice@example.com"),
      { source: "error-boundary" },
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://crash.example.com/api/7/store/");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["X-Sentry-Auth"]).toContain("sentry_key=pubKey99");

    const payload = JSON.parse(init.body as string);
    expect(payload.release).toBe("gdot-chat@0.4.0");
    expect(payload.tags).toEqual({ os: "ios", source: "error-boundary" });
    expect(payload.exception.values[0].type).toBe("TypeError");
    expect(payload.exception.values[0].value).toBe("Cannot read property of [REDACTED_EMAIL]");
    expect(payload.user).toBeUndefined();

    // Direct payload builder also scrubs
    const built = buildSentryEventPayload({
      ...report,
      message: "Leaked 10.0.0.1",
    });
    expect(built.exception.values[0].value).toBe("Leaked [REDACTED_IP]");
  });
});
