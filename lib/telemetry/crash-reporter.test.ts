import { afterEach, describe, expect, it, vi } from "vitest";

import * as SecureStoreModule from "expo-secure-store";

const secureStub = SecureStoreModule as unknown as {
  __keys(): string[];
  __resetSecureStoreStub(): void;
};
import {
  buildSentryEventPayload,
  createCrashReporter,
  FALLBACK_EVENT_ID,
  generateEventId,
  normalizeError,
  parseGlitchTipDsn,
  registrableDomain,
  validateGlitchTipDsn,
  type CrashStorageAdapter,
} from "./crash-reporter";
import {
  CRASH_REPORTS_ENC_STORAGE_KEY,
  CRASH_REPORTS_KEY_SECURE_KEY,
  CRASH_REPORTS_LEGACY_STORAGE_KEY,
  createEncryptedCrashStorage,
  memoryCrashStorage,
  type CrashSecureKeyStore,
} from "./crash-storage";
import {
  DESTRUCTIVE_SIGN_OUT_STEPS,
  destructiveSignOut,
  type DestructiveSignOutDeps,
} from "@/lib/session/destructive-sign-out";
import { wipeAfterFailedPins } from "@/lib/session/attempt-wipe";

const HOME = { homeserverUrl: "https://chat.example.com/v1" };

function makeMemoryStorage(): CrashStorageAdapter & { map: Map<string, string> } {
  return memoryCrashStorage();
}

function makeSecure(opts: { available?: boolean; fail?: boolean } = {}) {
  const map = new Map<string, string>();
  const store: CrashSecureKeyStore & { map: Map<string, string> } = {
    map,
    async getItemAsync(k) {
      if (opts.fail) throw new Error("keystore locked");
      return map.get(k) ?? null;
    },
    async setItemAsync(k, v) {
      if (opts.fail) throw new Error("keystore locked");
      map.set(k, v);
    },
    async deleteItemAsync(k) {
      map.delete(k);
    },
    async isAvailableAsync() {
      return opts.available ?? true;
    },
  };
  return store;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("crash-reporter", () => {
  it("parses valid HTTPS GlitchTip DSNs and rejects insecure or malformed DSNs", () => {
    const valid = parseGlitchTipDsn("https://abc123key@crash.example.com/42", HOME);
    expect(valid).toEqual({
      publicKey: "abc123key",
      host: "crash.example.com",
      projectId: "42",
      storeUrl: "https://crash.example.com/api/42/store/",
    });

    expect(parseGlitchTipDsn("http://abc123key@crash.example.com/42", HOME)).toBeNull();
    expect(parseGlitchTipDsn("https://crash.example.com/42", HOME)).toBeNull();
    expect(parseGlitchTipDsn("https://abc@crash.example.com/notanumber", HOME)).toBeNull();
    expect(parseGlitchTipDsn("not-a-url", HOME)).toBeNull();
    expect(parseGlitchTipDsn("", HOME)).toBeNull();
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
      getHomeserverUrl: () => HOME.homeserverUrl,
      getAllowedDsnHosts: () => [],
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

describe("SEC-18 DSN host policy", () => {
  it("allows the homeserver host, its subdomains and sibling hosts on the same registrable domain", () => {
    for (const host of ["chat.example.com", "crash.example.com", "gt.chat.example.com", "example.com"]) {
      expect(parseGlitchTipDsn(`https://k@${host}/1`, HOME), host).not.toBeNull();
    }
    expect(
      parseGlitchTipDsn("https://k@crash.example.com:8443/1", { homeserverUrl: "https://chat.example.com:443" }),
    ).not.toBeNull();
  });

  it("rejects look-alike and third-party hosts", () => {
    for (const host of [
      "example.com.evil.test",
      "chat.example.com.attacker.test",
      "notexample.com",
      "evil-example.com",
      "sentry.io",
      "glitchtip.other.org",
    ]) {
      const r = validateGlitchTipDsn(`https://k@${host}/1`, HOME);
      expect(r.ok, host).toBe(false);
      if (!r.ok) expect(r.reason).toBe("host-not-allowed");
    }
  });

  it("handles multi-label public suffixes without allowing the whole suffix", () => {
    expect(registrableDomain("chat.example.co.uk")).toBe("example.co.uk");
    const uk = { homeserverUrl: "https://chat.example.co.uk" };
    expect(parseGlitchTipDsn("https://k@crash.example.co.uk/1", uk)).not.toBeNull();
    expect(parseGlitchTipDsn("https://k@crash.evil.co.uk/1", uk)).toBeNull();
    const ir = { homeserverUrl: "https://chat.myserver.co.ir" };
    expect(parseGlitchTipDsn("https://k@crash.myserver.co.ir/1", ir)).not.toBeNull();
    expect(parseGlitchTipDsn("https://k@other.co.ir/1", ir)).toBeNull();
  });

  it("honours an explicit allow-list (exact host or wildcard)", () => {
    const policy = { allowedHosts: ["collector.crash-host.test", "*.logs.test"], homeserverUrl: null };
    expect(parseGlitchTipDsn("https://k@collector.crash-host.test/1", policy)).not.toBeNull();
    expect(parseGlitchTipDsn("https://k@a.logs.test/1", policy)).not.toBeNull();
    expect(parseGlitchTipDsn("https://k@logs.test/1", policy)).not.toBeNull();
    expect(parseGlitchTipDsn("https://k@evil.crash-host.test/1", policy)).toBeNull();
  });

  it("rejects everything when neither homeserver nor allow-list is known (fail closed)", () => {
    expect(parseGlitchTipDsn("https://k@crash.example.com/1", {})).toBeNull();
    // IP homeserver has no registrable domain
    expect(parseGlitchTipDsn("https://k@crash.example.com/1", { homeserverUrl: "https://203.0.113.9" })).toBeNull();
  });

  it.each([
    ["https://k@localhost/1", "private-host"],
    ["https://k@foo.localhost/1", "private-host"],
    ["https://k@127.0.0.1/1", "private-host"],
    ["https://k@10.1.2.3/1", "private-host"],
    ["https://k@172.16.0.1/1", "private-host"],
    ["https://k@172.31.255.255/1", "private-host"],
    ["https://k@192.168.0.1/1", "private-host"],
    ["https://k@169.254.10.10/1", "private-host"],
    ["https://k@0.0.0.0/1", "private-host"],
    ["https://k@[::1]/1", "private-host"],
    ["https://k@[fd00::1]/1", "private-host"],
    ["https://k@[fe80::1]/1", "private-host"],
    ["https://k@printer.local/1", "private-host"],
    ["https://k@db.internal/1", "private-host"],
    ["https://k@intranet/1", "private-host"],
    ["https://k@8.8.8.8/1", "ip-literal"],
    ["https://k@[2001:db8::1]/1", "ip-literal"],
    ["https://k:secret@crash.example.com/1", "has-password"],
    ["http://k@crash.example.com/1", "not-https"],
    ["ftp://k@crash.example.com/1", "not-https"],
  ])("rejects %s (%s)", (dsn, reason) => {
    const r = validateGlitchTipDsn(dsn, {
      homeserverUrl: HOME.homeserverUrl,
      allowedHosts: ["localhost", "127.0.0.1", "printer.local"],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe(reason);
      expect(r.message.length).toBeGreaterThan(0);
    }
  });

  it("does not upload when the saved DSN points to a disallowed host", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response("{}", { status: 200 }));
    const reporter = createCrashReporter({
      storage: makeMemoryStorage(),
      fetchImpl: fetchMock as unknown as typeof fetch,
      getOptIn: () => true,
      getDsn: () => "https://k@collector.attacker.test/1",
      getHomeserverUrl: () => HOME.homeserverUrl,
      getAllowedDsnHosts: () => [],
    });
    await reporter.recordCrash(new Error("boom"));
    expect(fetchMock).not.toHaveBeenCalled();
    // ...but the crash is still kept locally
    expect(await reporter.getCrashReports()).toHaveLength(1);
  });

  it("uses the build-time allow-list env and the real active homeserver by default", async () => {
    const prev = process.env.EXPO_PUBLIC_CRASH_DSN_ALLOWED_HOSTS;
    process.env.EXPO_PUBLIC_CRASH_DSN_ALLOWED_HOSTS = "collector.allowed-fixture.test";
    try {
      expect(parseGlitchTipDsn("https://k@collector.allowed-fixture.test/1")).not.toBeNull();
      expect(parseGlitchTipDsn("https://k@collector.other-fixture.test/1")).toBeNull();
    } finally {
      if (prev === undefined) delete process.env.EXPO_PUBLIC_CRASH_DSN_ALLOWED_HOSTS;
      else process.env.EXPO_PUBLIC_CRASH_DSN_ALLOWED_HOSTS = prev;
    }
  });
});

describe("SEC-18 event ids", () => {
  it("generates 32-hex ids from WebCrypto", () => {
    const a = generateEventId();
    const b = generateEventId();
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(a).not.toBe(b);
  });

  it("falls back to expo-crypto when global crypto is missing, never Math.random", async () => {
    const randomSpy = vi.spyOn(Math, "random");
    vi.stubGlobal("crypto", undefined);
    const id = generateEventId();
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(randomSpy).not.toHaveBeenCalled();
  });

  it("uses a deterministic sentinel (no Math.random) when no CSPRNG exists at all", async () => {
    const randomSpy = vi.spyOn(Math, "random");
    vi.stubGlobal("crypto", undefined);
    vi.doMock("expo-crypto", () => ({}));
    vi.resetModules();
    const mod = await import("./crash-reporter");
    expect(() => mod.generateEventId()).toThrow();
    const reporter = mod.createCrashReporter({ storage: makeMemoryStorage(), getOptIn: () => false });
    const report = await reporter.recordCrash(new Error("x"));
    expect(report.id).toBe(FALLBACK_EVENT_ID);
    expect(randomSpy).not.toHaveBeenCalled();
    vi.doUnmock("expo-crypto");
    vi.resetModules();
  });
});

describe("SEC-18 normalizeError", () => {
  it("never serializes arbitrary thrown objects", () => {
    const secret = "salam in matn mahramane ast";
    const out = normalizeError({ text: secret, nested: { body: secret }, code: "E_PARSE" });
    expect(out.message).toBe("[REDACTED_OBJECT code=E_PARSE]");
    expect(JSON.stringify(out)).not.toContain(secret);
    expect(normalizeError({ toJSON: () => secret })).toEqual({
      name: "Error",
      message: "[REDACTED_OBJECT]",
      stack: "",
    });
    const circular: Record<string, unknown> = { name: "Weird Failure!" };
    circular.self = circular;
    expect(normalizeError(circular).message).toBe("[REDACTED_OBJECT]");
  });

  it("keeps Error instances and string throws (scrubbed later)", () => {
    const e = new TypeError("bad");
    expect(normalizeError(e)).toEqual({ name: "TypeError", message: "bad", stack: e.stack ?? "" });
    expect(normalizeError("plain").message).toBe("plain");
    expect(normalizeError(42).message).toBe("[Thrown number]");
  });

  it("records arbitrary objects without leaking their content", async () => {
    const reporter = createCrashReporter({ storage: makeMemoryStorage(), getOptIn: () => false });
    const r = await reporter.recordCrash({ messageBody: "private chat", chatId: "abc" });
    expect(r.message).toBe("[REDACTED_OBJECT]");
    expect(JSON.stringify(await reporter.getCrashReports())).not.toContain("private chat");
  });
});

describe("SEC-18 encrypted crash storage", () => {
  it("stores only an authenticated v2 envelope on disk and round-trips reports", async () => {
    const disk = makeMemoryStorage();
    const secure = makeSecure();
    const storage = createEncryptedCrashStorage({ disk, secure });
    const reporter = createCrashReporter({ storage, getOptIn: () => false });

    await reporter.recordCrash(new Error("DiskSecretMarker failure"));
    expect(disk.map.has(CRASH_REPORTS_LEGACY_STORAGE_KEY)).toBe(false);
    // The injected adapter is used as-is by the reporter, so exercise the encrypted adapter directly.
    await storage.setItem("ignored", JSON.stringify([{ id: "1", message: "DiskSecretMarker" }]));
    const stored = disk.map.get(CRASH_REPORTS_ENC_STORAGE_KEY)!;
    expect(stored).toBeTruthy();
    expect(stored).not.toContain("DiskSecretMarker");
    const env = JSON.parse(stored);
    expect(env.v).toBe(2);
    expect(typeof env.iv).toBe("string");
    expect(typeof env.ct).toBe("string");
    expect(secure.map.has(CRASH_REPORTS_KEY_SECURE_KEY)).toBe(true);
    expect(await storage.getItem("ignored")).toContain("DiskSecretMarker");

    // Fresh IV per write
    await storage.setItem("ignored", JSON.stringify([{ id: "1" }]));
    expect(JSON.parse(disk.map.get(CRASH_REPORTS_ENC_STORAGE_KEY)!).iv).not.toBe(env.iv);
  });

  it("uses a random 12-byte IV", async () => {
    const disk = makeMemoryStorage();
    const storage = createEncryptedCrashStorage({ disk, secure: makeSecure() });
    await storage.setItem("x", "[]");
    const env = JSON.parse(disk.map.get(CRASH_REPORTS_ENC_STORAGE_KEY)!);
    const iv = Uint8Array.from(atob(env.iv), (c) => c.charCodeAt(0));
    expect(iv.byteLength).toBe(12);
  });

  it("discards tampered ciphertext", async () => {
    const disk = makeMemoryStorage();
    const storage = createEncryptedCrashStorage({ disk, secure: makeSecure() });
    await storage.setItem("x", JSON.stringify([{ id: "a" }]));
    const env = JSON.parse(disk.map.get(CRASH_REPORTS_ENC_STORAGE_KEY)!);
    const ct = Uint8Array.from(atob(env.ct), (c) => c.charCodeAt(0));
    ct[0] ^= 0xff;
    env.ct = btoa(String.fromCharCode(...ct));
    disk.map.set(CRASH_REPORTS_ENC_STORAGE_KEY, JSON.stringify(env));
    expect(await storage.getItem("x")).toBeNull();
    expect(disk.map.has(CRASH_REPORTS_ENC_STORAGE_KEY)).toBe(false);
  });

  it.each([
    ["unavailable", { available: false }],
    ["failing", { fail: true }],
  ])("falls back to RAM only when SecureStore is %s (never plaintext on disk)", async (_label, opts) => {
    const disk = makeMemoryStorage();
    const storage = createEncryptedCrashStorage({ disk, secure: makeSecure(opts) });
    await disk.setItem(CRASH_REPORTS_LEGACY_STORAGE_KEY, "[]");
    await storage.setItem("x", JSON.stringify([{ id: "ram", message: "RamOnlyMarker" }]));
    expect(storage.mode()).toBe("memory");
    expect([...disk.map.keys()]).toEqual([]);
    expect(await storage.getItem("x")).toContain("RamOnlyMarker");
  });

  it("purges the legacy plaintext key on read, write, and startup purge", async () => {
    const disk = makeMemoryStorage();
    const storage = createEncryptedCrashStorage({ disk, secure: makeSecure() });
    await disk.setItem(CRASH_REPORTS_LEGACY_STORAGE_KEY, JSON.stringify([{ id: "legacy" }]));
    await storage.getItem("x");
    expect(disk.map.has(CRASH_REPORTS_LEGACY_STORAGE_KEY)).toBe(false);

    await disk.setItem(CRASH_REPORTS_LEGACY_STORAGE_KEY, "[]");
    await storage.setItem("x", "[]");
    expect(disk.map.has(CRASH_REPORTS_LEGACY_STORAGE_KEY)).toBe(false);

    await disk.setItem(CRASH_REPORTS_LEGACY_STORAGE_KEY, "[]");
    await storage.purgeLegacy();
    expect(disk.map.has(CRASH_REPORTS_LEGACY_STORAGE_KEY)).toBe(false);
    // Legacy plaintext is never migrated (it may already have leaked); it is simply deleted.
    expect(await storage.getItem("x")).toBe("[]");
  });

  it("wipe removes legacy + encrypted blobs and deletes (rotates) the SecureStore key", async () => {
    const disk = makeMemoryStorage();
    const secure = makeSecure();
    const storage = createEncryptedCrashStorage({ disk, secure });
    await storage.setItem("x", JSON.stringify([{ id: "a" }]));
    const keyBefore = secure.map.get(CRASH_REPORTS_KEY_SECURE_KEY);
    await disk.setItem(CRASH_REPORTS_LEGACY_STORAGE_KEY, "[]");
    await storage.wipe();
    expect(disk.map.size).toBe(0);
    expect(secure.map.has(CRASH_REPORTS_KEY_SECURE_KEY)).toBe(false);

    await storage.setItem("x", JSON.stringify([{ id: "b" }]));
    expect(secure.map.get(CRASH_REPORTS_KEY_SECURE_KEY)).not.toBe(keyBefore);
  });
});

describe("SEC-18 default reporter storage & wipe wiring", () => {
  it("clearCrashReports deletes the crash key from SecureStore", async () => {
    secureStub.__resetSecureStoreStub();
    const SecureStore = await import("expo-secure-store");
    await SecureStore.setItemAsync(CRASH_REPORTS_KEY_SECURE_KEY, "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
    const reporter = createCrashReporter({ getOptIn: () => false });
    await reporter.clearCrashReports();
    expect(secureStub.__keys()).not.toContain(CRASH_REPORTS_KEY_SECURE_KEY);
  });

  function wipeDeps(calls: string[], extra: Partial<DestructiveSignOutDeps> = {}): DestructiveSignOutDeps {
    return {
      authApi: { logout: async () => undefined },
      authStore: { getRefreshToken: async () => null, clear: async () => void calls.push("clear-secure-store") },
      pendingRevokes: { add: async () => undefined, list: async () => [], remove: async () => undefined } as unknown as DestructiveSignOutDeps["pendingRevokes"],
      stopSync: async () => undefined,
      db: { deleteDatabase: async () => undefined },
      kekManager: { wipeKek: async () => undefined },
      wipeMedia: async () => undefined,
      resetStores: async () => undefined,
      ...extra,
    };
  }

  it("destructive sign-out clears crash reports by default (no injected dep)", async () => {
    secureStub.__resetSecureStoreStub();
    const SecureStore = await import("expo-secure-store");
    await SecureStore.setItemAsync(CRASH_REPORTS_KEY_SECURE_KEY, "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
    const calls: string[] = [];
    const result = await destructiveSignOut(wipeDeps(calls));
    expect(result.failures).toEqual([]);
    expect(DESTRUCTIVE_SIGN_OUT_STEPS).toContain("clear-crash-reports");
    expect(secureStub.__keys()).not.toContain(CRASH_REPORTS_KEY_SECURE_KEY);
  });

  it("duress / wrong-PIN wipe (wipeAfterFailedPins) clears crash reports too", async () => {
    secureStub.__resetSecureStoreStub();
    const SecureStore = await import("expo-secure-store");
    await SecureStore.setItemAsync(CRASH_REPORTS_KEY_SECURE_KEY, "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
    const result = await wipeAfterFailedPins(wipeDeps([]));
    expect(result.failures).toEqual([]);
    expect(secureStub.__keys()).not.toContain(CRASH_REPORTS_KEY_SECURE_KEY);
  });

  it("a failing crash-report wipe is reported and does not stop the other steps", async () => {
    const calls: string[] = [];
    const result = await destructiveSignOut(
      wipeDeps(calls, {
        clearCrashReports: async () => {
          throw new Error("crash wipe failed");
        },
      }),
    );
    expect(result.failures).toEqual([{ step: "clear-crash-reports", error: "crash wipe failed" }]);
    expect(calls).toContain("clear-secure-store");
  });
});
