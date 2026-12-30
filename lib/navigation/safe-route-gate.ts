/**
 * FEAT-26 + FEAT-28: Shared safe navigation gate for notification taps and external deep links.
 *
 * Guarantees:
 *  - Only allow-listed routes can be navigated to.
 *  - Notification-only routes (ChatRoom, GroupRoom, devices, link-approve, message-requests) are
 *    reachable ONLY via a valid single-use opaque token resolved from SQLCipher.
 *  - External deep links (gdotchat://...) accept ONLY external-allowed routes with strictly
 *    validated parameters; everything else falls back to /(tabs)/chats and logs a sanitized
 *    warning containing NO query parameters or raw tokens.
 *  - Pending navigations queue in memory until the app lock is unlocked and SQLCipher is open.
 *  - Action-type external links require explicit user confirmation after unlock.
 */
import { devWarn } from "@/lib/ui/logger";
import {
  isValidNotificationToken,
  isValidRouteUuid,
  normalizeNotificationRouteTarget,
  type INotificationRouteStore,
  type NotificationRouteTarget,
} from "@/lib/db/notification-route-store";

import {
  ALLOWED_ABOUT_DOCS,
  getRouteClassification,
  SAFE_FALLBACK_PATH,
  type AllowedAboutDoc,
} from "./route-classification";

export const MAX_DEEP_LINK_LENGTH = 512;
export const MAX_QUERY_PARAM_LENGTH = 64;

export type SafeHref =
  | { pathname: "/(tabs)/chats" }
  | { pathname: "/about"; params?: { doc: AllowedAboutDoc } }
  | { pathname: "/ChatRoom"; params: { id: string } }
  | { pathname: "/GroupRoom"; params: { id: string } }
  | { pathname: "/devices" }
  | { pathname: "/link-approve" }
  | { pathname: "/message-requests" };

export type ExternalGateResult =
  | {
      allowed: true;
      routeKey: string;
      href: SafeHref;
      pathString: string;
      requiresConfirmation: boolean;
    }
  | {
      allowed: false;
      routeKey: null;
      href: { pathname: "/(tabs)/chats" };
      pathString: typeof SAFE_FALLBACK_PATH;
      reason: "invalid_url" | "too_long" | "blocked_route" | "invalid_params";
    };

export type PendingNavigationIntent =
  | { source: "notification"; token: string }
  | { source: "deep-link"; rawUrl: string };

export type PendingConfirmation = {
  title: string;
  description: string;
  href: SafeHref;
};

export type DrainDeps = {
  isUnlocked: () => boolean;
  isDbOpen: () => boolean;
  routeStore: Pick<INotificationRouteStore, "consume">;
  navigate: (href: SafeHref) => void;
  conversationExists?: (id: string) => Promise<boolean>;
  groupExists?: (id: string) => Promise<boolean>;
};

export type DrainOutcome =
  | { status: "idle" }
  | { status: "locked" }
  | { status: "navigated"; href: SafeHref; fallback: boolean }
  | { status: "awaiting_confirmation"; href: SafeHref };

function fallbackResult(
  reason: "invalid_url" | "too_long" | "blocked_route" | "invalid_params",
  warn?: (msg: string) => void,
): ExternalGateResult {
  // Never log query strings, raw URLs with params, or tokens.
  warn?.(`[safe-route-gate] blocked external link (${reason})`);
  return {
    allowed: false,
    routeKey: null,
    href: { pathname: SAFE_FALLBACK_PATH },
    pathString: SAFE_FALLBACK_PATH,
    reason,
  };
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Safely parses a gdotchat:// URL or relative path into a normalized pathname and search params.
 * Returns null for malformed URLs, unknown schemes, double-slash redirects, or path traversal.
 */
function parseIncomingPath(
  rawUrl: string,
): { pathname: string; params: URLSearchParams } | "too_long" | null {
  if (typeof rawUrl !== "string") return null;
  if (rawUrl.length === 0 || rawUrl.length > MAX_DEEP_LINK_LENGTH) return "too_long";
  if (hasControlChars(rawUrl)) return null;

  let pathWithQuery: string;
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(rawUrl);
  if (schemeMatch) {
    const scheme = schemeMatch[1]!.toLowerCase();
    if (scheme !== "gdotchat") return null;
    pathWithQuery = rawUrl.slice(schemeMatch[0].length);
  } else if (rawUrl.startsWith("/")) {
    // Reject protocol-relative URLs (//evil.example).
    if (rawUrl.startsWith("//")) return null;
    pathWithQuery = rawUrl.slice(1);
  } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawUrl)) {
    // Reject javascript:, intent:, http:, etc.
    return null;
  } else {
    return null;
  }

  // Strip fragment (#...).
  const hashIdx = pathWithQuery.indexOf("#");
  if (hashIdx >= 0) pathWithQuery = pathWithQuery.slice(0, hashIdx);

  const qIdx = pathWithQuery.indexOf("?");
  const rawPath = qIdx >= 0 ? pathWithQuery.slice(0, qIdx) : pathWithQuery;
  const rawQuery = qIdx >= 0 ? pathWithQuery.slice(qIdx + 1) : "";

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  if (hasControlChars(decodedPath)) return null;

  // Reject path traversal, backslashes, or double slashes.
  if (decodedPath.includes("..") || decodedPath.includes("\\")) return null;

  const trimmed = decodedPath.replace(/^\/+/, "").replace(/\/+$/, "");
  if (trimmed.includes("//")) return null;

  let params: URLSearchParams;
  try {
    params = new URLSearchParams(rawQuery);
  } catch {
    return null;
  }

  return { pathname: trimmed, params };
}

function normalizeRouteKey(pathname: string): string {
  if (pathname === "" || pathname === "index") return "index";
  if (pathname === "chats" || pathname === "(tabs)/chats") return "(tabs)/chats";
  return pathname;
}

/** Validates and resolves an external deep link URL strictly against the route allow-list. */
export function resolveExternalDeepLink(
  rawUrl: string,
  opts?: { warn?: (msg: string) => void },
): ExternalGateResult {
  const warn = opts?.warn ?? ((msg: string) => devWarn(msg));
  const parsed = parseIncomingPath(rawUrl);
  if (parsed === "too_long") return fallbackResult("too_long", warn);
  if (!parsed) return fallbackResult("invalid_url", warn);

  const routeKey = normalizeRouteKey(parsed.pathname);
  const entry = getRouteClassification(routeKey);
  if (!entry || entry.access !== "external-allowed") {
    return fallbackResult("blocked_route", warn);
  }

  if (routeKey === "index" || routeKey === "(tabs)/chats") {
    return {
      allowed: true,
      routeKey: "(tabs)/chats",
      href: { pathname: SAFE_FALLBACK_PATH },
      pathString: SAFE_FALLBACK_PATH,
      requiresConfirmation: Boolean(entry.requiresConfirmation),
    };
  }

  if (routeKey === "about") {
    const rawDoc = parsed.params.get("doc");
    if (rawDoc === null) {
      return {
        allowed: true,
        routeKey: "about",
        href: { pathname: "/about" },
        pathString: "/about",
        requiresConfirmation: Boolean(entry.requiresConfirmation),
      };
    }
    if (
      rawDoc.length > MAX_QUERY_PARAM_LENGTH ||
      !(ALLOWED_ABOUT_DOCS as readonly string[]).includes(rawDoc)
    ) {
      return fallbackResult("invalid_params", warn);
    }
    const doc = rawDoc as AllowedAboutDoc;
    return {
      allowed: true,
      routeKey: "about",
      href: { pathname: "/about", params: { doc } },
      pathString: `/about?doc=${doc}`,
      requiresConfirmation: Boolean(entry.requiresConfirmation),
    };
  }

  return fallbackResult("blocked_route", warn);
}

/** Maps a validated SQLCipher notification route target to a typed Expo Router href. */
export function resolveNotificationTarget(target: NotificationRouteTarget): SafeHref | null {
  const normalized = normalizeNotificationRouteTarget(target);
  if (!normalized) return null;
  switch (normalized.kind) {
    case "conversation":
      return isValidRouteUuid(normalized.id)
        ? { pathname: "/ChatRoom", params: { id: normalized.id } }
        : null;
    case "group":
      return isValidRouteUuid(normalized.id)
        ? { pathname: "/GroupRoom", params: { id: normalized.id } }
        : null;
    case "devices":
      return { pathname: "/devices" };
    case "link-approve":
      return { pathname: "/link-approve" };
    case "message-requests":
      return { pathname: "/message-requests" };
    case "chats":
      return { pathname: SAFE_FALLBACK_PATH };
  }
}

export class SafeRouteGate {
  private pending: PendingNavigationIntent | null = null;
  private confirmation: PendingConfirmation | null = null;
  private draining = false;
  private readonly listeners = new Set<() => void>();

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // Listener errors must never block navigation gating.
      }
    }
  }

  hasPending(): boolean {
    return this.pending !== null;
  }

  getConfirmation(): PendingConfirmation | null {
    return this.confirmation;
  }

  enqueueNotificationToken(rawToken: unknown): boolean {
    if (!isValidNotificationToken(rawToken)) {
      return false;
    }
    this.pending = { source: "notification", token: rawToken };
    this.emit();
    return true;
  }

  enqueueDeepLink(rawUrl: string): boolean {
    const resolved = resolveExternalDeepLink(rawUrl);
    if (!resolved.allowed) {
      this.pending = { source: "deep-link", rawUrl: SAFE_FALLBACK_PATH };
      this.emit();
      return false;
    }
    this.pending = { source: "deep-link", rawUrl: resolved.pathString };
    this.emit();
    return true;
  }

  async drainIfReady(deps: DrainDeps): Promise<DrainOutcome> {
    if (!this.pending) return { status: "idle" };
    if (!deps.isUnlocked() || !deps.isDbOpen()) return { status: "locked" };
    if (this.draining) return { status: "idle" };

    this.draining = true;
    const intent = this.pending;
    this.pending = null;
    try {
      if (intent.source === "notification") {
        let target: NotificationRouteTarget | null = null;
        try {
          target = await deps.routeStore.consume(intent.token);
        } catch {
          target = null;
        }
        const href = target ? resolveNotificationTarget(target) : null;
        if (!href) {
          const fallback: SafeHref = { pathname: SAFE_FALLBACK_PATH };
          deps.navigate(fallback);
          return { status: "navigated", href: fallback, fallback: true };
        }
        if (href.pathname === "/ChatRoom" && deps.conversationExists) {
          const exists = await deps.conversationExists(href.params.id).catch(() => false);
          if (!exists) {
            const fallback: SafeHref = { pathname: SAFE_FALLBACK_PATH };
            deps.navigate(fallback);
            return { status: "navigated", href: fallback, fallback: true };
          }
        }
        if (href.pathname === "/GroupRoom" && deps.groupExists) {
          const exists = await deps.groupExists(href.params.id).catch(() => false);
          if (!exists) {
            const fallback: SafeHref = { pathname: SAFE_FALLBACK_PATH };
            deps.navigate(fallback);
            return { status: "navigated", href: fallback, fallback: true };
          }
        }
        deps.navigate(href);
        return { status: "navigated", href, fallback: false };
      }

      const resolved = resolveExternalDeepLink(intent.rawUrl);
      if (resolved.allowed && resolved.requiresConfirmation) {
        this.confirmation = {
          title: "Open link?",
          description: `This external link wants to open ${resolved.routeKey}.`,
          href: resolved.href,
        };
        this.emit();
        return { status: "awaiting_confirmation", href: resolved.href };
      }
      deps.navigate(resolved.href);
      return { status: "navigated", href: resolved.href, fallback: !resolved.allowed };
    } finally {
      this.draining = false;
    }
  }

  confirmPendingAction(deps: Pick<DrainDeps, "isUnlocked" | "navigate">): boolean {
    if (!this.confirmation || !deps.isUnlocked()) return false;
    const { href } = this.confirmation;
    this.confirmation = null;
    this.emit();
    deps.navigate(href);
    return true;
  }

  dismissPendingAction(): void {
    if (!this.confirmation) return;
    this.confirmation = null;
    this.emit();
  }

  /** Drops any queued intent or confirmation (called on sign-out, account switch, or duress wipe). */
  clearPending(): void {
    this.pending = null;
    this.confirmation = null;
    this.emit();
  }
}

export const safeRouteGate = new SafeRouteGate();
