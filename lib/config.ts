import { resolveApiBaseUrl } from "@/lib/config/api-base-url";

export { resolveApiBaseUrl } from "@/lib/config/api-base-url";

/** REST API base including /v1 suffix — must come from EXPO_PUBLIC_API_URL (or expo extra). */
export const API_BASE_URL = resolveApiBaseUrl();

/**
 * Step 11: sent as `X-Gdot-Client` on every request; the server answers 426 below its
 * Client:MinVersion. Keep equal to package.json / app.json "version" (a unit test checks).
 */
export const CLIENT_VERSION = "0.2.0";
export const CLIENT_VERSION_HEADER = "X-Gdot-Client";

export const SIGNALR_HUB_URL =
  API_BASE_URL.replace(/\/v1\/?$/, "") + "/hubs/messages";

/** @deprecated Immediate lock on background; kept as 0 for any leftover imports. */
export const APP_LOCK_BACKGROUND_MS = 0;

export const SYNC_POLL_INTERVAL_MS = 30_000;

/** Collapse bursts of EnvelopeAvailable / reconnect sync triggers. */
export const SYNC_PULL_DEBOUNCE_MS = 250;

export const MEDIA_CHUNK_TIMEOUT_MS = 120_000;

/** Product-level recording cap (not a transfer protocol limit). */
export const VIDEO_RECORD_MAX_MS = 20 * 60 * 1000;
export const VOICE_RECORD_MAX_MS = 20 * 60 * 1000;

/**
 * Live inbox via SignalR on all platforms (web + iOS/Android) while the app is
 * foregrounded. Native uses WebSockets; SyncService pauses the hub during
 * critical REST sends to avoid Android's single-host HTTP/WS contention, and
 * falls back to {@link SYNC_POLL_INTERVAL_MS} polling while disconnected.
 */
export const ENABLE_SIGNALR = true;

/**
 * Key-transparency public key (base64, 32-byte Ed25519) the app pins to verify signed tree heads
 * (Phase 1 step 5), from EXPO_PUBLIC_KT_PUBLIC_KEY at build time (the server logs it at startup; also
 * GET /v1/kt/public-key). Required in release builds since step 11 (the app shows a blocking error
 * without it); debug builds may leave it unset, which turns KT checks off.
 * Never fetch it at runtime: a pinned key is the point.
 */
export const KT_PUBLIC_KEY_BASE64: string | null =
  (typeof process !== "undefined" ? process.env.EXPO_PUBLIC_KT_PUBLIC_KEY : undefined) ?? null;

/**
 * Phase 1 step 6: the origin bound into every login-challenge signature. Must equal the server's
 * Identity:LoginOrigin; the app refuses to sign a challenge for any other origin.
 */
export const LOGIN_ORIGIN: string = process.env.EXPO_PUBLIC_LOGIN_ORIGIN ?? "gdot-chat";
