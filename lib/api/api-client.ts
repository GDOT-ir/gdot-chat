import { API_BASE_URL } from "@/lib/config";

import type { AuthResult } from "@/lib/api/api-types";

import type { LoginChallenge, VerifyChallengeRequest } from "@/lib/api/auth-api";

import { httpFetch } from "@/lib/api/http-fetch";

import type { AuthStore } from "@/lib/session/auth-store";

import { isOfflineToken } from "@/lib/session/auth-store";

const REQUEST_TIMEOUT_MS = 45_000;

const REFRESH_TIMEOUT_MS = 15_000;

const TOKEN_REFRESH_BUFFER_MS = 60_000;

const MAX_RETRY_AFTER_MS = 5 * 60_000;

/** Parse HTTP Retry-After header (delta-seconds or HTTP-date) into clamped milliseconds. */
export function parseRetryAfterMs(
  raw: string | null | undefined,
  nowMs = Date.now(),
): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/^-/.test(trimmed)) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return undefined;
    return Math.min(Math.round(seconds * 1000), MAX_RETRY_AFTER_MS);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isNaN(dateMs)) return undefined;
  return Math.min(Math.max(0, dateMs - nowMs), MAX_RETRY_AFTER_MS);
}

export class ApiError extends Error {

  constructor(

    message: string,

    public readonly status: number,

    public readonly retryAfterMs?: number,

  ) {

    super(message);

    this.name = "ApiError";

  }

}

/** True when the server rejected an operational call because this device is still PENDING (SEC-26). */
export function isDevicePendingError(err: unknown): boolean {
  return err instanceof ApiError && err.status === 403 && err.message.includes("DEVICE_PENDING");
}

function isAuthPath(path: string): boolean {

  return (

    path.startsWith("/auth/challenge") ||
    path.startsWith("/auth/verify") ||
    path.startsWith("/auth/refresh") ||
    // Anonymous step-8 endpoints used by a new (not yet signed-in) device.
    path === "/link-sessions" ||
    /^\/link-sessions\/[^/]+\/result$/.test(path) ||
    path.startsWith("/accounts/username-available")

  );

}

function isPendingPath(path: string): boolean {

  return path.startsWith("/messages/pending");

}

/** Raw (unqueued, unauthenticated) login calls handed to the re-login hook. */
export type ReauthTransport = {
  createChallenge(deviceId: string): Promise<LoginChallenge>;
  verifyChallenge(body: VerifyChallengeRequest): Promise<AuthResult>;
};

/**
 * Re-login when the refresh token is gone or rejected (Phase 1 step 7): the app signs a fresh
 * challenge with this phone's identity key + hardware DSK. Returns null when it cannot (e.g. the
 * app is locked, so the identity key is not available) — the session then expires as before.
 */
export type Reauthenticator = (transport: ReauthTransport) => Promise<AuthResult | null>;

export class ApiClient {

  private reauthenticator: Reauthenticator | null = null;

  private refreshInFlight: Promise<boolean> | null = null;

  private pendingAbort: AbortController | null = null;

  private httpTail: Promise<unknown> = Promise.resolve();

  /**
   * @param baseUrl defaults to EXPO_PUBLIC_API_URL; tests point a client at a specific API instance.
   */
  constructor(
    private readonly authStore: AuthStore,
    private readonly baseUrl: string = API_BASE_URL,
  ) {}

  setReauthenticator(fn: Reauthenticator | null): void {
    this.reauthenticator = fn;
  }

  /** Cancel in-flight pullPending fetch and wait for it to release the HTTP slot. */

  async abortBackgroundRequests(): Promise<void> {

    // #endregion

    this.pendingAbort?.abort();

    await this.httpTail;

  }

  private scheduleHttp<T>(

    lane: "sync" | "priority",

    fn: () => Promise<T>,

  ): Promise<T> {

    if (lane === "priority") {

      this.pendingAbort?.abort();

    }

    const run = this.httpTail.then(fn);

    this.httpTail = run.catch(() => {});

    return run;

  }

  async get<T>(path: string): Promise<T> {

    return this.request<T>("GET", path, undefined, false, "sync");

  }

  /** GET that returns parsed JSON plus selected response headers (lowercased keys). */
  async getWithResponseHeaders<T>(
    path: string,
    headerNames: readonly string[],
  ): Promise<{ data: T; headers: Record<string, string | null> }> {
    const captured: Record<string, string | null> = {};
    const data = await this.scheduleHttp("sync", () =>
      this.requestOnce<T>("GET", path, undefined, false, "sync", undefined, "json", (getHeader) => {
        for (const name of headerNames) {
          captured[name.toLowerCase()] = getHeader(name);
        }
      }),
    );
    return { data, headers: captured };
  }

  /** GET that returns the raw response body text without calling JSON.parse. */
  async getText(path: string): Promise<string> {
    return this.request<string>("GET", path, undefined, false, "sync", undefined, "text");
  }

  /** GET / POST with extra request headers (e.g. the QR link secret, which never goes in a URL). */
  async getWithHeaders<T>(path: string, headers: Record<string, string>): Promise<T> {
    return this.request<T>("GET", path, undefined, false, "sync", headers);
  }

  async postWithHeaders<T>(path: string, body: unknown, headers: Record<string, string>): Promise<T> {
    return this.request<T>("POST", path, body, false, "sync", headers);
  }

  /** Send-path GET — not queued behind background sync. */

  async getPriority<T>(path: string): Promise<T> {

    return this.request<T>("GET", path, undefined, false, "priority");

  }

  async post<T>(path: string, body?: unknown): Promise<T> {

    return this.request<T>("POST", path, body, false, "sync");

  }

  /** Message send and other user-critical POSTs. */

  async postPriority<T>(
    path: string,
    body?: unknown,
    extraHeaders?: Record<string, string>,
  ): Promise<T> {
    return this.request<T>("POST", path, body, false, "priority", extraHeaders);
  }

  async put<T>(path: string, body?: unknown): Promise<T> {

    return this.request<T>("PUT", path, body, false, "sync");

  }

  async delete<T>(path: string, body?: unknown): Promise<T> {
    return this.request<T>("DELETE", path, body, false, "priority");
  }

  /** Audit v8 (SEC-96): anonymous JSON GET — NEVER attaches an Authorization header. */
  async getAnonymous<T>(
    path: string,
    extraHeaders?: Record<string, string>,
  ): Promise<T> {
    const url = this.baseUrl + path;
    const headers: Record<string, string> = {
      Accept: "application/json",
      Connection: "close",
      ...extraHeaders,
    };
    const res = await httpFetch(url, {
      method: "GET",
      headers,
      timeoutMs: REQUEST_TIMEOUT_MS,
      responseType: "text",
    });
    const text = await res.text();
    if (res.status < 200 || res.status >= 300) {
      let message = "Request failed (" + res.status + ")";
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed.error === "string") message = parsed.error;
      } catch {}
      throw new ApiError(message, res.status);
    }
    if (res.status === 204 || !text) return undefined as T;
    return JSON.parse(text) as T;
  }

  /** Round 6: anonymous JSON POST — NEVER attaches an Authorization header. */
  async postAnonymous<T>(
    path: string,
    body?: unknown,
    extraHeaders?: Record<string, string>,
  ): Promise<T> {
    const url = this.baseUrl + path;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
      Connection: "close",
      ...extraHeaders,
    };
    const res = await httpFetch(url, {
      method: "POST",
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      timeoutMs: REQUEST_TIMEOUT_MS,
      responseType: "text",
    });
    const text = await res.text();
    if (res.status < 200 || res.status >= 300) {
      let message = "Request failed (" + res.status + ")";
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed.error === "string") message = parsed.error;
      } catch {}
      throw new ApiError(message, res.status);
    }
    if (res.status === 204 || !text) return undefined as T;
    return JSON.parse(text) as T;
  }

  /** Round 6: anonymous DELETE — NEVER attaches an Authorization header. */
  async deleteAnonymous(
    path: string,
    extraHeaders?: Record<string, string>,
  ): Promise<void> {
    const url = this.baseUrl + path;
    const res = await httpFetch(url, {
      method: "DELETE",
      headers: { Accept: "application/json", Connection: "close", ...extraHeaders },
      timeoutMs: REQUEST_TIMEOUT_MS,
      responseType: "text",
    });
    if (res.status < 200 || res.status >= 300) {
      throw new ApiError("Request failed (" + res.status + ")", res.status);
    }
  }

  /** Anonymous binary GET — NEVER attaches an Authorization header. */
  async getAnonymousOctetStream(
    path: string,
    timeoutMs: number,
    signal?: AbortSignal,
    extraHeaders?: Record<string, string>,
  ): Promise<Uint8Array> {
    const url = this.baseUrl + path;
    const headers: Record<string, string> = {
      Accept: "application/octet-stream",
      Connection: "close",
      ...extraHeaders,
    };
    const res = await httpFetch(url, {
      method: "GET",
      headers,
      signal,
      timeoutMs,
      responseType: "bytes",
    });
    if (res.status < 200 || res.status >= 300) {
      throw new ApiError("Request failed (" + res.status + ")", res.status);
    }
    return res.bytes();
  }

  /** Round 6: anonymous binary PUT — NEVER attaches an Authorization header. */
  async putAnonymousOctetStream(
    path: string,
    body: Uint8Array,
    extraHeaders: Record<string, string>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const url = this.baseUrl + path;
    const headers: Record<string, string> = {
      Accept: "application/octet-stream",
      "Content-Type": "application/octet-stream",
      "Content-Length": String(body.byteLength),
      Connection: "close",
      ...extraHeaders,
    };
    const res = await httpFetch(url, {
      method: "PUT",
      headers,
      body,
      signal,
      timeoutMs,
      responseType: "bytes",
    });
    if (res.status < 200 || res.status >= 300) {
      throw new ApiError("Request failed (" + res.status + ")", res.status);
    }
  }

  async putOctetStream(
    path: string,
    body: Uint8Array,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.requestBinary("PUT", path, body, timeoutMs, "bytes", signal);
  }

  async postOctetStream(
    path: string,
    body: Uint8Array,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    return await this.requestBinary("POST", path, body, timeoutMs, "bytes", signal);
  }

  async getOctetStream(
    path: string,
    timeoutMs: number,
    signal?: AbortSignal,
    extraHeaders?: Record<string, string>,
  ): Promise<Uint8Array> {
    const res = await this.requestBinary("GET", path, undefined, timeoutMs, "bytes", signal, extraHeaders);
    return res;
  }

  async putOctetStreamJson<T>(
    path: string,
    body: Uint8Array,
    timeoutMs: number,
    extraHeaders?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<T> {
    const bytes = await this.requestBinary("PUT", path, body, timeoutMs, "bytes", signal, {
      Accept: "application/json",
      ...extraHeaders,
    });
    const text = new TextDecoder().decode(bytes);
    return text ? (JSON.parse(text) as T) : (undefined as T);
  }

  private async requestBinary(
    method: string,
    path: string,
    body: Uint8Array | undefined,
    timeoutMs: number,
    _responseType: "bytes",
    signal?: AbortSignal,
    extraHeaders?: Record<string, string>,
  ): Promise<Uint8Array> {
    if (!path.startsWith("/auth/")) {
      await this.ensureAccessTokenFresh();
    }
    const url = `${this.baseUrl}${path}`;
    const token = await this.authStore.getAccessToken();
    const headers: Record<string, string> = {
      Accept: "application/octet-stream",
      Connection: "close",
      ...extraHeaders,
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/octet-stream";
      headers["Content-Length"] = String(body.byteLength);
    }
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    const run = async (): Promise<Uint8Array> => {
      const res = await httpFetch(url, {
        method,
        headers,
        body,
        signal,
        timeoutMs,
        responseType: "bytes",
      });
      if (res.status === 401) {
        const refreshed = await this.tryRefreshToken();
        if (refreshed) {
          const retryToken = await this.authStore.getAccessToken();
          if (retryToken) headers.Authorization = `Bearer ${retryToken}`;
          const retry = await httpFetch(url, {
            method,
            headers,
            body,
            signal,
            timeoutMs,
            responseType: "bytes",
          });
          if (retry.status < 200 || retry.status >= 300) {
            throw new ApiError(await retry.text(), retry.status);
          }
          return retry.bytes();
        }
        throw new ApiError("Your sign-in has expired. Please sign in again.", 401);
      }
      if (res.status < 200 || res.status >= 300) {
        throw new ApiError(await res.text(), res.status);
      }
      if (res.status === 204) return new Uint8Array(0);
      return res.bytes();
    };

    return this.scheduleHttp("priority", run);
  }

  private async ensureAccessTokenFresh(): Promise<void> {

    const expiresAtStr = await this.authStore.getAccessTokenExpiresAt();

    if (!expiresAtStr) return;

    const msLeft = new Date(expiresAtStr).getTime() - Date.now();

    if (msLeft > TOKEN_REFRESH_BUFFER_MS) return;

    const tokenExpired = msLeft <= 0;

    if (!tokenExpired) {

      // #endregion

      void this.scheduleHttp("sync", () => this.refreshTokenInner());

      return;

    }

    // #endregion

    const ok = await this.tryRefreshToken();

    if (!ok) {

      await this.authStore.clearSessionExpired();

      throw new ApiError("Your sign-in has expired. Please sign in again.", 401);

    }

  }

  private async tryRefreshToken(): Promise<boolean> {

    if (this.refreshInFlight) return this.refreshInFlight;

    this.refreshInFlight = this.refreshTokenInner().finally(() => {

      this.refreshInFlight = null;

    });

    return this.refreshInFlight;

  }

  private async refreshTokenInner(): Promise<boolean> {
    const refreshToken = await this.authStore.getRefreshToken();
    if (refreshToken && isOfflineToken(refreshToken)) return false;
    if (!refreshToken) return this.reauthenticate();
    let res: Awaited<ReturnType<typeof httpFetch>>;
    try {
      res = await httpFetch(`${this.baseUrl}/auth/refresh`, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Connection: "close",
        },
        body: JSON.stringify({ refreshToken }),
        timeoutMs: REFRESH_TIMEOUT_MS,
      });
    } catch {
      // Offline / timeout: keep the session, try again later (no re-login without a server).
      return false;
    }
    if (res.status === 200) {
      try {
        const auth = JSON.parse(await res.text()) as AuthResult;
        await this.authStore.setTokens(auth);
        return true;
      } catch {
        return false;
      }
    }
    // The server rejected the refresh token (expired, revoked family, rotated elsewhere):
    // prove possession of the device keys again instead of asking for a password.
    if (res.status === 400 || res.status === 401 || res.status === 403) return this.reauthenticate();
    return false;
  }

  private async reauthenticate(): Promise<boolean> {
    const fn = this.reauthenticator;
    if (!fn) return false;
    try {
      const auth = await fn({
        createChallenge: (deviceId) => this.rawAuthPost<LoginChallenge>("/auth/challenge", { deviceId }),
        verifyChallenge: (body) => this.rawAuthPost<AuthResult>("/auth/verify", body),
      });
      if (!auth) return false;
      await this.authStore.setTokens(auth);
      return true;
    } catch {
      return false;
    }
  }

  /** Unqueued POST for the re-login (runs inside a queued request, so it must not queue). */
  private async rawAuthPost<T>(path: string, body: unknown): Promise<T> {
    const res = await httpFetch(`${this.baseUrl}${path}`, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json", Connection: "close" },
      body: JSON.stringify(body),
      timeoutMs: REFRESH_TIMEOUT_MS,
    });
    const text = await res.text();
    if (res.status < 200 || res.status >= 300) throw new ApiError(text || res.statusText, res.status);
    return JSON.parse(text) as T;
  }

  private async request<T>(

    method: string,

    path: string,

    body: unknown | undefined,

    isRetry: boolean,

    lane: "sync" | "priority",

    extraHeaders?: Record<string, string>,

    responseFormat: "json" | "text" = "json",

  ): Promise<T> {

    return this.scheduleHttp(lane, () =>

      this.requestOnce<T>(method, path, body, isRetry, lane, extraHeaders, responseFormat),

    );

  }

  private async requestOnce<T>(

    method: string,

    path: string,

    body: unknown | undefined,

    isRetry: boolean,

    lane: "sync" | "priority",

    extraHeaders?: Record<string, string>,

    responseFormat: "json" | "text" = "json",

    onHeaders?: (getHeader: (name: string) => string | null) => void,

  ): Promise<T> {

    if (!isAuthPath(path) && !isRetry) {

      await this.ensureAccessTokenFresh();

    }

    const url = `${this.baseUrl}${path}`;

    // #endregion

    const token = await this.authStore.getAccessToken();

    const headers: Record<string, string> = {

      Accept: "application/json",

      Connection: "close",

      ...extraHeaders,

    };

    if (body !== undefined) {

      headers["Content-Type"] = "application/json";

    }

    if (token) {

      headers.Authorization = `Bearer ${token}`;

    }

    const controller = new AbortController();

    if (lane === "sync" && isPendingPath(path)) {

      this.pendingAbort?.abort();

      this.pendingAbort = controller;

    }

    let status: number;

    let statusText: string;

    let bodyText: string;

    let retryAfterMs: number | undefined;

    try {

      const res = await httpFetch(url, {

        method,

        headers,

        body: body !== undefined ? JSON.stringify(body) : undefined,

        signal: controller.signal,

        timeoutMs: REQUEST_TIMEOUT_MS,

      });

      status = res.status;

      statusText = res.statusText;

      retryAfterMs = status === 429 ? parseRetryAfterMs(res.getHeader?.("retry-after")) : undefined;

      if (onHeaders) {
        onHeaders((name) => res.getHeader?.(name) ?? null);
      }

      bodyText = await res.text();

    } catch (e) {

      const detail = e instanceof Error ? e.message : String(e);

      // #endregion

      throw new Error(

        `Cannot reach API at ${this.baseUrl} (${detail}). ` +

          "Check EXPO_PUBLIC_API_URL matches your PC LAN IP and Windows Firewall allows port 5066.",

      );

    } finally {

      if (lane === "sync" && this.pendingAbort === controller) {

        this.pendingAbort = null;

      }

    }

    // #endregion

    if (status === 401 && !isRetry && !isAuthPath(path)) {

      if (isOfflineToken(token)) {

        // #endregion

        await this.authStore.clearSessionExpired();

        throw new ApiError("Your sign-in has expired. Please sign in again.", 401);

      }

      // #endregion

      const refreshed = await this.tryRefreshToken();

      if (refreshed) {

        return this.requestOnce<T>(method, path, body, true, lane, extraHeaders, responseFormat, onHeaders);

      }

      await this.authStore.clearSessionExpired();

      throw new ApiError("Your sign-in has expired. Please sign in again.", 401);

    }

    if (status < 200 || status >= 300) {

      throw new ApiError(bodyText || statusText, status, retryAfterMs);

    }

    if (responseFormat === "text") {

      return (status === 204 ? "" : bodyText) as T;

    }

    if (status === 204 || bodyText.length === 0) {

      return undefined as T;

    }

    return JSON.parse(bodyText) as T;

  }

}

