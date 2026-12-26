import AsyncStorage from "@react-native-async-storage/async-storage";
import { Platform } from "react-native";

import { activeProfile } from "@/lib/servers/active-profile";
import {
  CRASH_TELEMETRY_TOGGLE_ID,
  isCrashTelemetryEnabled,
  useSettingsStore,
} from "@/stores/settings-store";
import { scrubCrashReport } from "./crash-scrubber";
import {
  CRASH_REPORTS_ENC_STORAGE_KEY,
  CRASH_REPORTS_LEGACY_STORAGE_KEY,
  encryptedCrashStorage,
  purgeLegacyCrashReports,
  secureRandomBytes,
  type CrashStorageAdapter,
} from "./crash-storage";

/** @deprecated Legacy plaintext key (pre SEC-18). Kept only so old data can be purged. */
export const CRASH_REPORTS_STORAGE_KEY = CRASH_REPORTS_LEGACY_STORAGE_KEY;
export { CRASH_REPORTS_ENC_STORAGE_KEY, CRASH_REPORTS_LEGACY_STORAGE_KEY };
export type { CrashStorageAdapter };
export const MAX_CRASH_REPORTS = 20;
export const DEFAULT_APP_VERSION = "0.4.0";
/** Event id used when no CSPRNG exists at all (never Math.random()). */
export const FALLBACK_EVENT_ID = "0".repeat(32);

export type CrashSource = "error-boundary" | "global" | "manual";

export interface CrashReport {
  id: string;
  timestamp: string;
  name: string;
  message: string;
  stack: string;
  componentStack?: string;
  appVersion: string;
  platform: string;
  source: CrashSource;
}

export interface ParsedGlitchTipDsn {
  publicKey: string;
  host: string;
  projectId: string;
  storeUrl: string;
}

export interface SentryEventPayload {
  event_id: string;
  timestamp: string;
  level: "error";
  platform: "javascript";
  release: string;
  tags: {
    os: string;
    source: CrashSource;
  };
  exception: {
    values: Array<{
      type: string;
      value: string;
      stacktrace?: {
        frames: Array<{ filename: string }>;
      };
    }>;
  };
}

export interface RecordCrashOptions {
  source?: CrashSource;
  componentStack?: string;
  timestamp?: string;
}

/** SEC-18: which DSN hosts may receive crash reports. */
export interface DsnPolicyOptions {
  /** Extra hosts (exact or `*.example.com`) that are allowed besides the homeserver domain. */
  allowedHosts?: readonly string[];
  /** The user's configured homeserver URL (e.g. https://chat.example.com). */
  homeserverUrl?: string | null;
}

export interface CrashReporterDeps {
  storage?: CrashStorageAdapter;
  fetchImpl?: typeof fetch;
  getOptIn?: () => boolean;
  getDsn?: () => string;
  /** Homeserver URL used for the DSN host allow-list (default: the active server profile). */
  getHomeserverUrl?: () => string | null;
  /** Extra allowed DSN hosts (default: EXPO_PUBLIC_CRASH_DSN_ALLOWED_HOSTS, comma-separated). */
  getAllowedDsnHosts?: () => readonly string[];
  appVersion?: string;
  platform?: string;
  maxReports?: number;
}

/** 16 random bytes as hex from a CSPRNG (WebCrypto, else expo-crypto). Never Math.random(). */
export function generateEventId(): string {
  const bytes = secureRandomBytes(16);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------------------------------------------------------------------------
// DSN validation (SEC-18)
// ---------------------------------------------------------------------------

export type DsnValidation =
  | { ok: true; dsn: ParsedGlitchTipDsn }
  | { ok: false; reason: DsnRejectReason; message: string };

export type DsnRejectReason =
  | "empty"
  | "malformed"
  | "not-https"
  | "missing-key"
  | "has-password"
  | "bad-project"
  | "private-host"
  | "ip-literal"
  | "host-not-allowed";

const DSN_MESSAGES: Record<DsnRejectReason, string> = {
  empty: "Enter a DSN.",
  malformed: "This is not a valid DSN URL. Use https://<key>@crash.example.com/<projectId>.",
  "not-https": "The DSN must use https:// so crash reports are never sent in plaintext.",
  "missing-key": "The DSN is missing its public key (https://<key>@host/<projectId>).",
  "has-password": "The DSN must not contain a password.",
  "bad-project": "The DSN must end with a numeric project id (e.g. /1).",
  "private-host": "Local, private, or internal hosts are not allowed for crash uploads.",
  "ip-literal": "Raw IP addresses are not allowed for crash uploads. Use your server's domain name.",
  "host-not-allowed":
    "The DSN host must be your homeserver's domain or one of its subdomains (e.g. crash.<your-server>).",
};

/** Common multi-label public suffixes so "example.co.uk" is treated as one registrable domain. */
const MULTI_LABEL_SUFFIXES = new Set([
  "co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk",
  "com.au", "net.au", "org.au", "edu.au",
  "co.nz", "org.nz",
  "co.ir", "ac.ir", "gov.ir", "id.ir", "org.ir", "net.ir",
  "co.jp", "ne.jp", "or.jp",
  "com.br", "com.tr", "com.cn", "net.cn", "org.cn",
  "co.za", "com.mx", "co.in", "com.sg", "com.hk",
]);

const PRIVATE_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".lan",
  ".home",
  ".home.arpa",
  ".intranet",
  ".corp",
  ".localdomain",
];

function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.+$/, "");
}

function isIpv4Literal(host: string): boolean {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host);
}

function isIpv6Literal(host: string): boolean {
  return host.startsWith("[") || host.includes(":");
}

/** True for loopback, RFC1918, link-local, unspecified, CGNAT, mDNS and internal names. */
export function isPrivateOrLocalHost(rawHost: string): boolean {
  const host = normalizeHost(rawHost);
  if (!host) return true;
  if (!isIpv4Literal(host) && !isIpv6Literal(host) && !host.includes(".")) return true; // bare single-label hostnames are local
  if (host === "localhost" || PRIVATE_HOST_SUFFIXES.some((s) => host.endsWith(s))) return true;
  if (isIpv4Literal(host)) {
    const [a, b] = host.split(".").map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (isIpv6Literal(host)) {
    const v6 = host.replace(/^\[|\]$/g, "");
    if (v6 === "::1" || v6 === "::" || v6 === "0:0:0:0:0:0:0:1") return true;
    if (/^f[cd][0-9a-f]{0,2}:/.test(v6)) return true; // fc00::/7
    if (/^fe[89ab][0-9a-f]?:/.test(v6)) return true; // fe80::/10
    const mapped = v6.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
    if (mapped) return isPrivateOrLocalHost(mapped[1]);
    return false;
  }
  return false;
}

/** Registrable domain ("chat.example.com" -> "example.com", "a.example.co.uk" -> "example.co.uk"). */
export function registrableDomain(rawHost: string): string | null {
  const host = normalizeHost(rawHost);
  if (!host || isIpv4Literal(host) || isIpv6Literal(host)) return null;
  const labels = host.split(".").filter(Boolean);
  if (labels.length < 2) return null;
  const lastTwo = labels.slice(-2).join(".");
  if (MULTI_LABEL_SUFFIXES.has(lastTwo)) {
    return labels.length >= 3 ? labels.slice(-3).join(".") : null;
  }
  return lastTwo;
}

function hostFromUrl(raw: string | null | undefined): string | null {
  if (!raw || !raw.trim()) return null;
  const value = raw.trim();
  try {
    const u = new URL(value.includes("://") ? value : `https://${value}`);
    return normalizeHost(u.hostname) || null;
  } catch {
    return null;
  }
}

function matchesAllowedHost(host: string, pattern: string): boolean {
  const p = normalizeHost(pattern).replace(/^\*\./, "").replace(/^https?:\/\//, "").replace(/[:/].*$/, "");
  if (!p) return false;
  return host === p || host.endsWith(`.${p}`);
}

/** Build-time extra DSN hosts (comma-separated), e.g. a dedicated crash collector domain. */
/** Optional self-hosted GlitchTip / Sentry DSN supplied at build time (never persisted in AsyncStorage). */
export function getBuildCrashTelemetryDsn(): string {
  const raw =
    typeof process !== "undefined" ? process.env?.EXPO_PUBLIC_CRASH_TELEMETRY_DSN : undefined;
  return typeof raw === "string" ? raw.trim() : "";
}

export function getBuildAllowedDsnHosts(): string[] {
  const raw =
    typeof process !== "undefined" ? process.env?.EXPO_PUBLIC_CRASH_DSN_ALLOWED_HOSTS : undefined;
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** The homeserver this app is configured for (active server profile base URL). */
export function getConfiguredHomeserverUrl(): string | null {
  try {
    return activeProfile().baseUrl || null;
  } catch {
    return null;
  }
}

export function defaultDsnPolicy(): DsnPolicyOptions {
  return {
    allowedHosts: getBuildAllowedDsnHosts(),
    homeserverUrl: getConfiguredHomeserverUrl(),
  };
}

function isHostAllowed(host: string, policy: DsnPolicyOptions): boolean {
  for (const pattern of policy.allowedHosts ?? []) {
    if (matchesAllowedHost(host, pattern)) return true;
  }
  const home = hostFromUrl(policy.homeserverUrl);
  if (!home) return false;
  if (host === home || host.endsWith(`.${home}`)) return true;
  const base = registrableDomain(home);
  if (base && (host === base || host.endsWith(`.${base}`))) return true;
  return false;
}

/**
 * Validates a self-hosted GlitchTip / Sentry DSN of the form:
 *   https://<publicKey>@<host[:port]>/<projectId>
 * Requires HTTPS, no password, a public DNS hostname (no IP literals, no loopback / private /
 * link-local / mDNS / internal hosts), and a host on the allow-list or on the homeserver's
 * registrable domain. When `options` is omitted the app defaults (active homeserver +
 * EXPO_PUBLIC_CRASH_DSN_ALLOWED_HOSTS) are used.
 */
export function validateGlitchTipDsn(
  rawDsn: string,
  options: DsnPolicyOptions = defaultDsnPolicy(),
): DsnValidation {
  const fail = (reason: DsnRejectReason): DsnValidation => ({
    ok: false,
    reason,
    message: DSN_MESSAGES[reason],
  });
  const trimmed = (rawDsn ?? "").trim();
  if (!trimmed) return fail("empty");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return fail("malformed");
  }
  if (parsed.protocol !== "https:") return fail("not-https");
  if (parsed.password) return fail("has-password");
  if (!parsed.username) return fail("missing-key");
  if (!parsed.host || !parsed.hostname) return fail("malformed");

  const host = normalizeHost(parsed.hostname);
  if (isIpv4Literal(host) || isIpv6Literal(host)) {
    return fail(isPrivateOrLocalHost(host) ? "private-host" : "ip-literal");
  }
  if (isPrivateOrLocalHost(host)) return fail("private-host");

  const segments = parsed.pathname.split("/").filter(Boolean);
  if (segments.length === 0) return fail("bad-project");
  const projectId = segments[segments.length - 1];
  if (!/^[0-9]+$/.test(projectId)) return fail("bad-project");

  if (!isHostAllowed(host, options)) return fail("host-not-allowed");

  let publicKey: string;
  try {
    publicKey = decodeURIComponent(parsed.username);
  } catch {
    return fail("malformed");
  }

  const prefixPath = segments.slice(0, -1).join("/");
  const basePath = prefixPath ? `/${prefixPath}` : "";
  const storeUrl = `https://${parsed.host}${basePath}/api/${projectId}/store/`;

  return { ok: true, dsn: { publicKey, host: parsed.host, projectId, storeUrl } };
}

/** Parses a DSN; returns null when invalid or not allowed by the policy (see validateGlitchTipDsn). */
export function parseGlitchTipDsn(
  rawDsn: string,
  options?: DsnPolicyOptions,
): ParsedGlitchTipDsn | null {
  const result = options ? validateGlitchTipDsn(rawDsn, options) : validateGlitchTipDsn(rawDsn);
  return result.ok ? result.dsn : null;
}

export function buildSentryEventPayload(report: CrashReport): SentryEventPayload {
  const scrubbed = scrubCrashReport(report);
  const stackLines = scrubbed.stack
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 40);

  return {
    event_id: scrubbed.id.replace(/[^0-9a-f]/gi, "").padEnd(32, "0").slice(0, 32),
    timestamp: scrubbed.timestamp,
    level: "error",
    platform: "javascript",
    release: `gdot-chat@${scrubbed.appVersion}`,
    tags: {
      os: scrubbed.platform,
      source: scrubbed.source,
    },
    exception: {
      values: [
        {
          type: scrubbed.name || "Error",
          value: scrubbed.message || "Unknown error",
          ...(stackLines.length > 0
            ? {
                stacktrace: {
                  frames: stackLines.map((line) => ({ filename: line })),
                },
              }
            : {}),
        },
      ],
    },
  };
}

export async function sendCrashToGlitchTip(
  report: CrashReport,
  rawDsn: string,
  fetchImpl: typeof fetch = fetch,
  dsnPolicy?: DsnPolicyOptions,
): Promise<boolean> {
  const dsn = dsnPolicy ? parseGlitchTipDsn(rawDsn, dsnPolicy) : parseGlitchTipDsn(rawDsn);
  if (!dsn) return false;

  const payload = buildSentryEventPayload(report);
  const authHeader = `Sentry sentry_version=7, sentry_client=gdot-chat/${report.appVersion}, sentry_key=${dsn.publicKey}`;

  try {
    const res = await fetchImpl(dsn.storeUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Sentry-Auth": authHeader,
      },
      body: JSON.stringify(payload),
    });
    return res.ok;
  } catch {
    return false;
  }
}

const SAFE_META_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

/**
 * SEC-18: turn any thrown value into safe, minimal metadata. Never JSON.stringify()s unknown
 * objects (which could dump chat state); only a short safe `name` / `code` is kept.
 */
export function normalizeError(err: unknown): { name: string; message: string; stack: string } {
  if (err instanceof Error) {
    return {
      name: err.name || "Error",
      message: err.message || "",
      stack: err.stack || "",
    };
  }
  if (typeof err === "string") {
    return { name: "Error", message: err, stack: "" };
  }
  if (err !== null && typeof err === "object") {
    const o = err as { name?: unknown; code?: unknown; stack?: unknown };
    // Cross-realm / polyfilled Error objects: keep message/stack only if it is Error-like.
    const looksLikeError =
      typeof o.stack === "string" && typeof (o as { message?: unknown }).message === "string";
    if (looksLikeError) {
      return {
        name: typeof o.name === "string" && SAFE_META_RE.test(o.name) ? o.name : "Error",
        message: (o as { message: string }).message,
        stack: o.stack as string,
      };
    }
    const parts: string[] = [];
    if (typeof o.name === "string" && SAFE_META_RE.test(o.name)) parts.push(`name=${o.name}`);
    const code = typeof o.code === "number" ? String(o.code) : o.code;
    if (typeof code === "string" && SAFE_META_RE.test(code)) parts.push(`code=${code}`);
    return {
      name: "Error",
      message: parts.length > 0 ? `[REDACTED_OBJECT ${parts.join(" ")}]` : "[REDACTED_OBJECT]",
      stack: "",
    };
  }
  if (typeof err === "number" || typeof err === "boolean" || typeof err === "bigint") {
    return { name: "Error", message: `[Thrown ${typeof err}]`, stack: "" };
  }
  return { name: "Error", message: err === undefined || err === null ? "[Thrown empty value]" : "[REDACTED_OBJECT]", stack: "" };
}

function parseReports(raw: string | null): CrashReport[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is CrashReport =>
        Boolean(item) && typeof item === "object" && typeof item.id === "string",
    );
  } catch {
    return [];
  }
}

export function createCrashReporter(deps: CrashReporterDeps = {}) {
  const usesDefaultStorage = deps.storage === undefined;
  const storage: CrashStorageAdapter = deps.storage ?? encryptedCrashStorage;
  const storageKey = usesDefaultStorage ? CRASH_REPORTS_ENC_STORAGE_KEY : CRASH_REPORTS_STORAGE_KEY;
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const getOptIn =
    deps.getOptIn ??
    (() => isCrashTelemetryEnabled(useSettingsStore.getState().toggles));
  const getDsn = deps.getDsn ?? getBuildCrashTelemetryDsn;
  const getHomeserverUrl = deps.getHomeserverUrl ?? getConfiguredHomeserverUrl;
  const getAllowedDsnHosts = deps.getAllowedDsnHosts ?? getBuildAllowedDsnHosts;
  const appVersion = deps.appVersion ?? DEFAULT_APP_VERSION;
  const platform = deps.platform ?? Platform.OS;
  const maxReports = Math.max(1, deps.maxReports ?? MAX_CRASH_REPORTS);

  let globalInstalled = false;
  let queue: Promise<unknown> = Promise.resolve();

  function dsnPolicy(): DsnPolicyOptions {
    let homeserverUrl: string | null = null;
    let allowedHosts: readonly string[] = [];
    try {
      homeserverUrl = getHomeserverUrl();
    } catch {
      homeserverUrl = null;
    }
    try {
      allowedHosts = getAllowedDsnHosts() ?? [];
    } catch {
      allowedHosts = [];
    }
    return { homeserverUrl, allowedHosts };
  }

  /** The DSN policy this reporter enforces (used by the Settings card for the same check). */
  function getDsnPolicy(): DsnPolicyOptions {
    return dsnPolicy();
  }

  async function purgeLegacy(): Promise<void> {
    try {
      if (usesDefaultStorage) {
        await purgeLegacyCrashReports();
      } else {
        await AsyncStorage.removeItem(CRASH_REPORTS_LEGACY_STORAGE_KEY);
      }
    } catch {
      // best effort
    }
  }

  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = queue.then(fn, fn);
    queue = run.catch(() => undefined);
    return run;
  }

  async function readReports(): Promise<CrashReport[]> {
    try {
      return parseReports(await storage.getItem(storageKey));
    } catch {
      return [];
    }
  }

  async function getCrashReports(): Promise<CrashReport[]> {
    await purgeLegacy();
    if (usesDefaultStorage) return readReports();
    return serial(readReports);
  }

  async function recordCrash(
    error: unknown,
    options: RecordCrashOptions = {},
  ): Promise<CrashReport> {
    const normalized = normalizeError(error);
    const scrubbed = scrubCrashReport({
      name: normalized.name,
      message: normalized.message,
      stack: normalized.stack,
      ...(options.componentStack ? { componentStack: options.componentStack } : {}),
    });

    let id: string;
    try {
      id = generateEventId();
    } catch {
      // No CSPRNG at all: deterministic sentinel rather than a predictable Math.random() id.
      id = FALLBACK_EVENT_ID;
    }

    const report: CrashReport = {
      id,
      timestamp: options.timestamp ?? new Date().toISOString(),
      name: scrubbed.name,
      message: scrubbed.message,
      stack: scrubbed.stack,
      ...(scrubbed.componentStack
        ? { componentStack: scrubbed.componentStack }
        : {}),
      appVersion,
      platform,
      source: options.source ?? "manual",
    };

    await purgeLegacy();
    const persist = async () => {
      const existing = await readReports();
      const next = [report, ...existing].slice(0, maxReports);
      try {
        await storage.setItem(storageKey, JSON.stringify(next));
      } catch {
        // Storage full or unavailable; never throw inside a crash handler.
      }
    };
    // The encrypted adapter serializes internally; custom adapters are serialized here.
    if (usesDefaultStorage) await persist();
    else await serial(persist);

    if (getOptIn() && typeof fetchImpl === "function") {
      const dsn = getDsn();
      if (dsn) {
        await sendCrashToGlitchTip(report, dsn, fetchImpl, dsnPolicy());
      }
    }

    return report;
  }

  /** Clears saved reports, the encrypted blob, the legacy plaintext key and rotates the key. */
  async function clearCrashReports(): Promise<void> {
    try {
      if (usesDefaultStorage) {
        await encryptedCrashStorage.wipe();
      } else {
        await serial(async () => {
          await storage.removeItem(storageKey);
        });
        await encryptedCrashStorage.wipe();
      }
    } catch {
      // best effort
    }
  }

  async function exportCrashReportsJson(): Promise<string> {
    const reports = await getCrashReports();
    return JSON.stringify(
      {
        exportedAt: new Date().toISOString(),
        appVersion,
        platform,
        count: reports.length,
        reports,
      },
      null,
      2,
    );
  }

  function installGlobalCrashHandler(): void {
    // Startup: delete any plaintext crash logs written by older versions.
    void purgeLegacy();
    if (globalInstalled) return;
    const errorUtils = (
      globalThis as unknown as {
        ErrorUtils?: {
          getGlobalHandler?: () => ((error: unknown, isFatal?: boolean) => void) | undefined;
          setGlobalHandler?: (handler: (error: unknown, isFatal?: boolean) => void) => void;
        };
      }
    ).ErrorUtils;

    if (!errorUtils?.setGlobalHandler) return;
    globalInstalled = true;
    const prev = errorUtils.getGlobalHandler?.();
    errorUtils.setGlobalHandler((err: unknown, isFatal?: boolean) => {
      void recordCrash(err, { source: "global" });
      if (typeof prev === "function") {
        prev(err, isFatal);
      }
    });
  }

  return {
    recordCrash,
    getCrashReports,
    clearCrashReports,
    exportCrashReportsJson,
    installGlobalCrashHandler,
    getDsnPolicy,
    getConfiguredDsn: () => {
      try {
        return getDsn() ?? "";
      } catch {
        return "";
      }
    },
  };
}

export const crashReporter = createCrashReporter();

export const recordCrash = crashReporter.recordCrash;
export const getCrashReports = crashReporter.getCrashReports;
export const clearCrashReports = crashReporter.clearCrashReports;
export const exportCrashReportsJson = crashReporter.exportCrashReportsJson;
export const installGlobalCrashHandler = crashReporter.installGlobalCrashHandler;
export const getCrashDsnPolicy = crashReporter.getDsnPolicy;

export { CRASH_TELEMETRY_TOGGLE_ID };
