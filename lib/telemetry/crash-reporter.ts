import AsyncStorage from "@react-native-async-storage/async-storage";
import { Platform } from "react-native";

import {
  CRASH_TELEMETRY_TOGGLE_ID,
  isCrashTelemetryEnabled,
  useSettingsStore,
} from "@/stores/settings-store";
import { scrubCrashReport } from "./crash-scrubber";

export const CRASH_REPORTS_STORAGE_KEY = "gdot_crash_reports_v1";
export const MAX_CRASH_REPORTS = 20;
export const DEFAULT_APP_VERSION = "0.4.0";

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

export interface CrashStorageAdapter {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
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

export interface CrashReporterDeps {
  storage?: CrashStorageAdapter;
  fetchImpl?: typeof fetch;
  getOptIn?: () => boolean;
  getDsn?: () => string;
  appVersion?: string;
  platform?: string;
  maxReports?: number;
}

function generateEventId(): string {
  const bytes = new Uint8Array(16);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Parses a self-hosted GlitchTip / Sentry DSN of the form:
 *   https://<publicKey>@<host[:port]>/<projectId>
 * Strictly requires HTTPS so scrubbed crash reports are never sent in plaintext.
 */
export function parseGlitchTipDsn(rawDsn: string): ParsedGlitchTipDsn | null {
  const trimmed = rawDsn.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (!parsed.username || !parsed.host) return null;

  const segments = parsed.pathname.split("/").filter(Boolean);
  if (segments.length === 0) return null;
  const projectId = segments[segments.length - 1];
  if (!/^[0-9]+$/.test(projectId)) return null;

  const prefixPath = segments.slice(0, -1).join("/");
  const basePath = prefixPath ? `/${prefixPath}` : "";
  const storeUrl = `https://${parsed.host}${basePath}/api/${projectId}/store/`;

  return {
    publicKey: decodeURIComponent(parsed.username),
    host: parsed.host,
    projectId,
    storeUrl,
  };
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
): Promise<boolean> {
  const dsn = parseGlitchTipDsn(rawDsn);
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

function normalizeError(err: unknown): { name: string; message: string; stack: string } {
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
  try {
    return { name: "Error", message: JSON.stringify(err), stack: "" };
  } catch {
    return { name: "Error", message: String(err), stack: "" };
  }
}

export function createCrashReporter(deps: CrashReporterDeps = {}) {
  const storage: CrashStorageAdapter = deps.storage ?? AsyncStorage;
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const getOptIn =
    deps.getOptIn ??
    (() => isCrashTelemetryEnabled(useSettingsStore.getState().toggles));
  const getDsn =
    deps.getDsn ?? (() => useSettingsStore.getState().crashTelemetryDsn ?? "");
  const appVersion = deps.appVersion ?? DEFAULT_APP_VERSION;
  const platform = deps.platform ?? Platform.OS;
  const maxReports = Math.max(1, deps.maxReports ?? MAX_CRASH_REPORTS);

  let globalInstalled = false;

  async function getCrashReports(): Promise<CrashReport[]> {
    try {
      const raw = await storage.getItem(CRASH_REPORTS_STORAGE_KEY);
      if (!raw) return [];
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

    const report: CrashReport = {
      id: generateEventId(),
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

    const existing = await getCrashReports();
    const next = [report, ...existing].slice(0, maxReports);
    try {
      await storage.setItem(CRASH_REPORTS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Storage full or unavailable; never throw inside a crash handler.
    }

    if (getOptIn() && typeof fetchImpl === "function") {
      const dsn = getDsn();
      if (dsn) {
        await sendCrashToGlitchTip(report, dsn, fetchImpl);
      }
    }

    return report;
  }

  async function clearCrashReports(): Promise<void> {
    await storage.removeItem(CRASH_REPORTS_STORAGE_KEY);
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
  };
}

export const crashReporter = createCrashReporter();

export const recordCrash = crashReporter.recordCrash;
export const getCrashReports = crashReporter.getCrashReports;
export const clearCrashReports = crashReporter.clearCrashReports;
export const exportCrashReportsJson = crashReporter.exportCrashReportsJson;
export const installGlobalCrashHandler = crashReporter.installGlobalCrashHandler;

export { CRASH_TELEMETRY_TOGGLE_ID };
