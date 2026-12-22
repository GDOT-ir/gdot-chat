/**
 * Privacy-first PII scrubber for local and opt-in self-hosted crash reports (FEAT-09).
 * Strips emails, JWTs/Bearer tokens, UUIDs, IPv4/IPv6 addresses, phone numbers,
 * URL query strings, user filesystem paths, and long hex/base64 secrets while
 * keeping error types, stack frames, filenames, and line numbers intact.
 */

export interface ScrubbableCrashInput {
  name: string;
  message: string;
  stack: string;
  componentStack?: string;
}

const BEARER_RE = /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const QUERY_RE = /(https?:\/\/[^\s"'<>)?]+)\?[^\s"'<>)]+/gi;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const IPV4_RE = /\b(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b/g;
const IPV6_RE = /\b(?:[0-9a-f]{1,4}:){2,7}[0-9a-f]{1,4}\b/gi;
const PHONE_RE = /(?<!\d)(?:\+\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)[\s.-]?|\d{2,4}[\s.-])\d{3,4}[\s.-]\d{3,4}(?!\d)/g;

const MAC_USER_PATH_RE = /\/Users\/[^/\s:)"']+/g;
const LINUX_USER_PATH_RE = /\/home\/[^/\s:)"']+/g;
const WIN_USER_PATH_RE = /[A-Za-z]:\\Users\\[^\\\s:)"']+/g;
const ANDROID_USER_PATH_RE = /\/data\/user\/\d+\/[^/\s:)"']+/g;
const IOS_CONTAINER_PATH_RE = /\/var\/mobile\/Containers\/Data\/Application\/[^/\s:)"']+/g;

// Long hex secrets (>= 24 hex chars) or base64-like secrets (>= 32 chars with base64 punctuation or mixed digits)
const LONG_HEX_RE = /\b[0-9a-fA-F]{24,}\b/g;
const LONG_B64_RE = /(?<![A-Za-z0-9_/.:-])[A-Za-z0-9+/]{28,}={0,2}(?![A-Za-z0-9_/.:-])/g;

function redactLongBase64(match: string): string {
  // Keep plain alphabetic JS identifiers (e.g. long CamelCaseComponentNames) intact.
  const hasDigit = /\d/.test(match);
  const hasB64Punct = /[+/=]/.test(match);
  if (!hasDigit && !hasB64Punct) {
    return match;
  }
  return "[REDACTED_SECRET]";
}

export function scrubCrashText(input: string): string {
  if (!input) return "";
  return input
    .replace(BEARER_RE, "Bearer [REDACTED_TOKEN]")
    .replace(JWT_RE, "[REDACTED_TOKEN]")
    .replace(EMAIL_RE, "[REDACTED_EMAIL]")
    .replace(QUERY_RE, "$1?[REDACTED_QUERY]")
    .replace(MAC_USER_PATH_RE, "/Users/[REDACTED_USER]")
    .replace(LINUX_USER_PATH_RE, "/home/[REDACTED_USER]")
    .replace(WIN_USER_PATH_RE, "C:\\Users\\[REDACTED_USER]")
    .replace(ANDROID_USER_PATH_RE, "/data/user/[REDACTED_USER]")
    .replace(
      IOS_CONTAINER_PATH_RE,
      "/var/mobile/Containers/Data/Application/[REDACTED_UUID]",
    )
    .replace(UUID_RE, "[REDACTED_UUID]")
    .replace(IPV4_RE, "[REDACTED_IP]")
    .replace(IPV6_RE, "[REDACTED_IP]")
    .replace(PHONE_RE, "[REDACTED_PHONE]")
    .replace(LONG_HEX_RE, "[REDACTED_SECRET]")
    .replace(LONG_B64_RE, redactLongBase64);
}

export function scrubCrashReport<T extends ScrubbableCrashInput>(report: T): T {
  return {
    ...report,
    name: scrubCrashText(report.name),
    message: scrubCrashText(report.message),
    stack: scrubCrashText(report.stack),
    ...(report.componentStack !== undefined
      ? { componentStack: scrubCrashText(report.componentStack) }
      : {}),
  };
}
