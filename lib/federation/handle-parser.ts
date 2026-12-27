import type { ParsedHandle } from "./federation-types";

const HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const USERNAME_RE = /^[a-z0-9_.-]{1,64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Strictly normalize a federated server domain (lowercase, trim, optional :port).
 * Rejects whitespace, control characters, path separators, query/fragment/userinfo, or invalid ports.
 */
export function normalizeServerDomain(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length === 0 || trimmed.length > 253) return null;

  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return null;
    const ch = trimmed[i];
    if (ch === "/" || ch === "\\" || ch === "?" || ch === "#" || ch === "@" || ch === "%") {
      return null;
    }
  }

  let hostPart = trimmed;
  let portPart: string | null = null;
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx >= 0) {
    if (trimmed.indexOf(":", colonIdx + 1) >= 0) return null;
    hostPart = trimmed.slice(0, colonIdx);
    const rawPort = trimmed.slice(colonIdx + 1);
    if (!/^\d{1,5}$/.test(rawPort)) return null;
    const port = Number(rawPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    portPart = String(port);
  }

  if (hostPart.endsWith(".")) {
    hostPart = hostPart.slice(0, -1);
  }

  if (hostPart.length === 0 || hostPart.length > 253 || hostPart.includes("..")) {
    return null;
  }

  if (!HOSTNAME_RE.test(hostPart) || UUID_RE.test(hostPart)) {
    return null;
  }

  return portPart ? hostPart + ":" + portPart : hostPart;
}

/**
 * Parse a user handle (alice or alice@server-b.example) against the current profile's
 * home server domain. Returns null if the input is malformed.
 */
export function parseFederatedHandle(
  input: string | null | undefined,
  localServerDomain?: string | null,
): ParsedHandle | null {
  if (!input) return null;
  const trimmed = input.trim();
  if (trimmed.length === 0) return null;

  const normalizedLocal = normalizeServerDomain(localServerDomain ?? null);
  const atIdx = trimmed.indexOf("@");

  if (atIdx < 0) {
    const username = trimmed.toLowerCase();
    if (!USERNAME_RE.test(username)) return null;
    return {
      username,
      serverDomain: normalizedLocal,
      isLocal: true,
      isRemote: false,
      canonicalHandle: normalizedLocal ? username + "@" + normalizedLocal : username,
    };
  }

  if (atIdx === 0 || atIdx === trimmed.length - 1 || trimmed.indexOf("@", atIdx + 1) >= 0) {
    return null;
  }

  const username = trimmed.slice(0, atIdx).trim().toLowerCase();
  const domain = normalizeServerDomain(trimmed.slice(atIdx + 1));
  if (!USERNAME_RE.test(username) || !domain) return null;

  const isLocal = normalizedLocal !== null && domain === normalizedLocal;
  return {
    username,
    serverDomain: domain,
    isLocal,
    isRemote: !isLocal,
    canonicalHandle: username + "@" + domain,
  };
}
