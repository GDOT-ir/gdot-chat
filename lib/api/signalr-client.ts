import * as signalR from "@microsoft/signalr";
import { Platform } from "react-native";

import { markUpgradeRequired } from "@/lib/app-gate/app-gate";
import { CLIENT_VERSION, CLIENT_VERSION_HEADER, SIGNALR_HUB_URL } from "@/lib/config";
import { beforeRequest, pinErrorFor } from "@/lib/servers/runtime";
import type { AuthStore } from "@/lib/session/auth-store";
import { isOfflineToken } from "@/lib/session/auth-store";

export type EnvelopeAvailableHandler = (envelopeId: string) => void;
export type SignalRConnectionHandler = (connected: boolean) => void;
export type PreKeysLowHandler = (remainingCount: number) => void;
export type SessionResetHandler = (fromDeviceId: string) => void;
export type GroupMembershipChangedHandler = (payload: {
  groupId: string;
  change: string;
  actorUserId: string;
  subjectUserId?: string | null;
  at?: string;
}) => void;

/** Step 8 identity pushes (payload fields camelCase or PascalCase). */
export type IdentityEvent =
  | { kind: "DeviceListChanged"; userId: string; version: number }
  | { kind: "PendingDeviceAdded"; userId: string; deviceId: string; activatesAt: number; version: number }
  | { kind: "CosignRequested"; linkId: string; firstDeviceId: string };
export type IdentityEventHandler = (event: IdentityEvent) => void;

/** Normalise a raw SignalR identity payload (exported for tests). */
export function parseIdentityEvent(kind: IdentityEvent["kind"], raw: Record<string, unknown> | null | undefined): IdentityEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const pick = (k: string) => raw[k] ?? raw[k.charAt(0).toUpperCase() + k.slice(1)];
  const str = (k: string) => (typeof pick(k) === "string" ? (pick(k) as string) : null);
  const num = (k: string) => (typeof pick(k) === "number" ? (pick(k) as number) : null);
  if (kind === "DeviceListChanged") {
    const userId = str("userId");
    const version = num("version");
    return userId && version !== null ? { kind, userId, version } : null;
  }
  if (kind === "PendingDeviceAdded") {
    const userId = str("userId");
    const deviceId = str("deviceId");
    const activatesAt = num("activatesAt");
    const version = num("version");
    return userId && deviceId && activatesAt !== null && version !== null ? { kind, userId, deviceId, activatesAt, version } : null;
  }
  const linkId = str("linkId");
  const firstDeviceId = str("firstDeviceId");
  return linkId && firstDeviceId ? { kind, linkId, firstDeviceId } : null;
}

/**
 * P2-15: append ?client_version= to a hub URL (keeping existing query params / fragment) so negotiate and
 * WebSocket upgrades — which cannot carry custom headers — pass the server's /hubs/* version gate.
 */
export function withClientVersionQuery(url: string, version: string = CLIENT_VERSION): string {
  const hashAt = url.indexOf("#");
  const base = hashAt >= 0 ? url.slice(0, hashAt) : url;
  const hash = hashAt >= 0 ? url.slice(hashAt) : "";
  const qAt = base.indexOf("?");
  const path = qAt >= 0 ? base.slice(0, qAt) : base;
  const params = (qAt >= 0 ? base.slice(qAt + 1) : "").split("&").filter((kv) => kv && !kv.startsWith("client_version="));
  params.push("client_version=" + encodeURIComponent(version));
  return path + "?" + params.join("&") + hash;
}

/** P2-15: true when a SignalR start/negotiate error is the server's 426 UPGRADE_REQUIRED. */
export function isUpgradeRequiredError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { statusCode?: unknown; message?: unknown };
  if (e.statusCode === 426) return true;
  return typeof e.message === "string" && (/(^|\D)426(\D|$)/.test(e.message) || e.message.includes("UPGRADE_REQUIRED"));
}

/** Backoff for withAutomaticReconnect (ms). Final null stops retrying until manual connect. */
const RECONNECT_DELAYS_MS = [0, 2_000, 5_000, 10_000, 30_000];

export class SignalRClient {
  private connection: signalR.HubConnection | null = null;
  private onEnvelope: EnvelopeAvailableHandler | null = null;
  private onConnection: SignalRConnectionHandler | null = null;
  private onPreKeysLow: PreKeysLowHandler | null = null;
  private onSessionReset: SessionResetHandler | null = null;
  private onGroupMembershipChanged: GroupMembershipChangedHandler | null = null;
  private onIdentityEvent: IdentityEventHandler | null = null;
  private connectInFlight: Promise<void> | null = null;
  /** When false, ignore automatic reconnect / don't auto-start (background / stop). */
  private desireConnected = false;

  constructor(private readonly authStore: AuthStore) {}

  setEnvelopeHandler(handler: EnvelopeAvailableHandler | null): void {
    this.onEnvelope = handler;
  }

  setConnectionHandler(handler: SignalRConnectionHandler | null): void {
    this.onConnection = handler;
  }

  setPreKeysLowHandler(handler: PreKeysLowHandler | null): void {
    this.onPreKeysLow = handler;
  }

  setSessionResetHandler(handler: SessionResetHandler | null): void {
    this.onSessionReset = handler;
  }

  setGroupMembershipChangedHandler(
    handler: GroupMembershipChangedHandler | null,
  ): void {
    this.onGroupMembershipChanged = handler;
  }

  setIdentityEventHandler(handler: IdentityEventHandler | null): void {
    this.onIdentityEvent = handler;
  }

  isConnected(): boolean {
    return this.connection?.state === signalR.HubConnectionState.Connected;
  }

  async connect(): Promise<void> {
    this.desireConnected = true;
    if (this.connection?.state === signalR.HubConnectionState.Connected) {
      this.emitConnection(true);
      return;
    }
    if (this.connectInFlight) {
      return this.connectInFlight;
    }

    this.connectInFlight = this.connectInner().finally(() => {
      this.connectInFlight = null;
    });
    return this.connectInFlight;
  }

  private async connectInner(): Promise<void> {
    if (!this.desireConnected) return;
    if (this.connection?.state === signalR.HubConnectionState.Connected) {
      this.emitConnection(true);
      return;
    }

    const token = await this.authStore.getAccessToken();
    if (!token || isOfflineToken(token)) {
      this.emitConnection(false);
      return;
    }

    await this.disposeConnection();

    if (!this.desireConnected) return;

    const accessTokenFactory = async () => {
      const latest = await this.authStore.getAccessToken();
      return latest && !isOfflineToken(latest) ? latest : "";
    };

    // Prefer accessTokenFactory over embedding the JWT in a hand-built URL.
    // WebSockets still transmit the token as ?access_token= (browser/RN cannot
    // set Authorization on the WS handshake); the server only accepts that
    // query param on /hubs/* and request logging redacts it.
    const options: signalR.IHttpConnectionOptions = {
      accessTokenFactory,
      // P2-15: /hubs/* is version-gated like /v1/*; the URL also carries ?client_version= for WS upgrades.
      headers: { [CLIENT_VERSION_HEADER]: CLIENT_VERSION },
    };
    const hubUrl = withClientVersionQuery(SIGNALR_HUB_URL);

    // Round 4: the WebSocket obeys the same server-trust rules as REST (native pinning on the socket).
    try {
      beforeRequest(SIGNALR_HUB_URL);
    } catch {
      this.emitConnection(false);
      return;
    }

    const builder = new signalR.HubConnectionBuilder()
      .withAutomaticReconnect(RECONNECT_DELAYS_MS)
      .configureLogging(signalR.LogLevel.None);

    if (Platform.OS === "web") {
      this.connection = builder.withUrl(hubUrl, options).build();
    } else {
      this.connection = builder
        .withUrl(hubUrl, {
          ...options,
          transport: signalR.HttpTransportType.WebSockets,
          skipNegotiation: true,
        })
        .build();
    }

    this.connection.on("EnvelopeAvailable", (payload: { envelopeId: string }) => {
      this.onEnvelope?.(payload.envelopeId);
    });

    this.connection.on(
      "PreKeysLow",
      (payload: { remainingCount?: number; RemainingCount?: number }) => {
        const remaining =
          payload.remainingCount ?? payload.RemainingCount ?? 0;
        this.onPreKeysLow?.(remaining);
      },
    );

    this.connection.on(
      "SessionResetRequested",
      (payload: {
        fromDeviceId?: string;
        FromDeviceId?: string;
      }) => {
        const from = payload.fromDeviceId ?? payload.FromDeviceId;
        if (from) this.onSessionReset?.(from);
      },
    );

    this.connection.on(
      "GroupMembershipChanged",
      (payload: {
        groupId?: string;
        GroupId?: string;
        change?: string;
        Change?: string;
        actorUserId?: string;
        ActorUserId?: string;
        subjectUserId?: string | null;
        SubjectUserId?: string | null;
        at?: string;
        At?: string;
      }) => {
        const groupId = payload.groupId ?? payload.GroupId;
        const change = payload.change ?? payload.Change;
        const actorUserId = payload.actorUserId ?? payload.ActorUserId;
        if (!groupId || !change || !actorUserId) return;
        this.onGroupMembershipChanged?.({
          groupId,
          change,
          actorUserId,
          subjectUserId:
            payload.subjectUserId ?? payload.SubjectUserId ?? null,
          at: payload.at ?? payload.At,
        });
      },
    );

    for (const kind of ["DeviceListChanged", "PendingDeviceAdded", "CosignRequested"] as const) {
      this.connection.on(kind, (payload: Record<string, unknown>) => {
        const ev = parseIdentityEvent(kind, payload);
        if (ev) this.onIdentityEvent?.(ev);
      });
    }

    this.connection.onreconnecting(() => {
      this.emitConnection(false);
    });

    this.connection.onreconnected(() => {
      if (!this.desireConnected) return;
      this.emitConnection(true);
    });

    this.connection.onclose(() => {
      this.emitConnection(false);
      // If we still want to be live (foreground) and auto-reconnect exhausted,
      // leave disconnected so SyncService poll fallback / next connect() can recover.
    });

    try {
      await this.connection.start();
      if (!this.desireConnected) {
        await this.disposeConnection();
        return;
      }
      this.emitConnection(true);
    } catch (err) {
      if (isUpgradeRequiredError(err)) {
        // P2-15: the server refused this app version on /hubs/*; open the update gate, stop retrying.
        this.desireConnected = false;
        markUpgradeRequired(JSON.stringify({ error: "UPGRADE_REQUIRED", minVersion: null }));
        await this.disposeConnection();
        this.emitConnection(false);
        return;
      }
      // A native pin failure on the socket blocks the profile in the UI (no silent retry loop).
      pinErrorFor(SIGNALR_HUB_URL);
      await this.disposeConnection();
      this.emitConnection(false);
    }
  }

  async disconnect(): Promise<void> {
    this.desireConnected = false;
    await this.disposeConnection();
    this.emitConnection(false);
  }

  async reconnect(): Promise<void> {
    // Keep desireConnected true across a forced rebuild (e.g. token refresh).
    const want = this.desireConnected;
    await this.disposeConnection();
    this.emitConnection(false);
    if (want) {
      await this.connect();
    }
  }

  /**
   * Disconnect, run `fn`, reconnect. History: added in June 2026 while SignalR could still fall
   * back to long polling, which held Android HTTP connections and starved fetch(). Native now
   * always uses WebSockets with skipNegotiation (RN runs WebSockets on its own client, apart from
   * the XHR / `Connection: close` REST path), so SyncService no longer wraps sends or receipts in
   * this — doing so tore the live connection down on every message and receipt. Kept for callers
   * that truly need the transport idle (none on the message path).
   */
  async runWithTransportPaused<T>(fn: () => Promise<T>): Promise<T> {
    const wasDesired = this.desireConnected;
    const wasConnected = this.isConnected();
    if (wasConnected || wasDesired) {
      await this.disconnect();
    }
    try {
      return await fn();
    } finally {
      if (wasDesired) {
        await this.connect();
      }
    }
  }

  private async disposeConnection(): Promise<void> {
    const conn = this.connection;
    this.connection = null;
    if (!conn) return;
    try {
      await conn.stop();
    } catch {
      /* noop */
    }
  }

  private emitConnection(connected: boolean): void {
    this.onConnection?.(connected);
  }
}
