/**
 * Privacy-first PII scrubber for local and opt-in self-hosted crash reports (FEAT-09, SEC-18).
 * Strips emails, JWTs/Bearer tokens, UUIDs, IPv4/IPv6 addresses, phone numbers,
 * URL query strings, user filesystem paths, long hex/base64 secrets, quoted or JSON
 * user payloads, and non-ASCII (e.g. Persian/Arabic/Cyrillic/CJK/emoji) text runs
 * while keeping error types, stack frames, filenames, and line numbers intact.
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

// SEC-18: structured JSON payloads ({"text": ...} / [{"a":1}]) that may carry chat content.
const JSON_OBJECT_RE = /\{\s*"[^{}]*(?:\{[^{}]*\}[^{}]*)*\}/g;
const JSON_ARRAY_RE = /\[\s*(?:\{|")[\s\S]*?\]/g;
// SEC-18: quoted spans: "..."  '...'  `...`  “...”  ‘...’  «...»  '...ASCII quotes already covered'
const QUOTED_RE = /"([^"\n]*)"|'([^'\n]*)'|`([^`\n]*)`|\u201C([^\u201D\n]*)\u201D|\u2018([^\u2019\n]*)\u2019|\u00AB([^\u00BB\n]*)\u00BB/g;
// SEC-18: runs of non-ASCII characters (plus ASCII spaces/punctuation inside the run) — user text,
// display names, group names in Persian, Arabic, Hebrew, Cyrillic, CJK, emoji, etc.
const NON_ASCII_RUN_RE = /[^\x00-\x7F][^\n]*?[^\x00-\x7F]|[^\x00-\x7F]/g;

function redactLongBase64(match: string): string {
  // Keep plain alphabetic JS identifiers (e.g. long CamelCaseComponentNames) intact.
  const hasDigit = /\d/.test(match);
  const hasB64Punct = /[+/=]/.test(match);
  if (!hasDigit && !hasB64Punct) {
    return match;
  }
  return "[REDACTED_SECRET]";
}

/**
 * A quoted span is kept only when it is a single code identifier / property name / module
 * specifier (e.g. 'undefined', "userId", `expo-crypto`, "@scope/pkg"), which engines put in
 * TypeError messages. Anything else (spaces, punctuation, non-ASCII) may be user content.
 */
function isSafeQuotedToken(inner: string): boolean {
  if (inner.length === 0) return true;
  if (inner.length > 64) return false;
  return /^@?[A-Za-z_$][A-Za-z0-9_$.\-/]*$/.test(inner) || /^\d+$/.test(inner);
}

function redactQuoted(input: string): string {
  return input.replace(QUOTED_RE, (match: string, ...groups: unknown[]) => {
    const inner = groups.slice(0, 6).find((g) => typeof g === "string") as string | undefined;
    if (inner === undefined || isSafeQuotedToken(inner)) return match;
    const open = match[0];
    const close = match[match.length - 1];
    return `${open}[REDACTED_TEXT]${close}`;
  });
}

/** Scrub free text (message, component stack, stack header lines). */
export function scrubCrashText(input: string): string {
  if (!input) return "";
  return redactQuoted(
    input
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
      .replace(LONG_B64_RE, redactLongBase64)
      .replace(JSON_OBJECT_RE, "[REDACTED_PAYLOAD]")
      .replace(JSON_ARRAY_RE, "[REDACTED_PAYLOAD]"),
  ).replace(NON_ASCII_RUN_RE, "[REDACTED_TEXT]");
}

/** Hermes/JSC/V8 stack frame: "    at fn (file:1:2)", "fn@file:1:2", "at file:1:2". */
const STACK_FRAME_RE = /^\s*(?:at\s+\S|[^\s@]+@\S|\S+@)/;

/**
 * Scrub a JS stack while keeping ASCII frame lines (function names, filenames, line/column
 * numbers). The header line ("TypeError: <message>") and any non-frame line are scrubbed as
 * free text, so message text embedded in the stack cannot leak.
 */
export function scrubCrashStack(stack: string): string {
  if (!stack) return "";
  return stack
    .split("\n")
    .map((line) => {
      const scrubbed = scrubCrashText(line);
      if (STACK_FRAME_RE.test(line) && /^[\x00-\x7F]*$/.test(line)) {
        // Frame line: keep identifiers; still apply secret/PII/path scrubbing but undo nothing else.
        return scrubFrameLine(line);
      }
      return scrubbed;
    })
    .join("\n");
}

function scrubFrameLine(line: string): string {
  // Frame lines are ASCII code locations; run the standard scrubber but keep quoted identifiers.
  return line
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
    .replace(LONG_HEX_RE, "[REDACTED_SECRET]")
    .replace(LONG_B64_RE, redactLongBase64);
}

export function scrubCrashReport<T extends ScrubbableCrashInput>(report: T): T {
  return {
    ...report,
    name: scrubCrashText(report.name),
    message: scrubCrashText(report.message),
    stack: scrubCrashStack(report.stack),
    ...(report.componentStack !== undefined
      ? { componentStack: scrubCrashText(report.componentStack) }
      : {}),
  };
}
