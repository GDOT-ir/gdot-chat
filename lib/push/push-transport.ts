import AsyncStorage from "@react-native-async-storage/async-storage";
import nativeBgSync, { type GdotBackgroundSyncNative } from "gdot-background-sync";
import { activeNames } from "@/lib/servers/active-profile";

export type PushMode = "auto" | "direct" | "off";
export type ActiveTransportKind = "fcm" | "direct_ws" | "off";
export type PushPlatform = "fcm" | "apns";

export type PushProbeResult = {
  fcmConfigured: boolean;
  fcmReachable: boolean;
  reason: string | null;
  probeId: string | null;
  platform?: PushPlatform | null;
  pushConfigured?: boolean;
  pushReachable?: boolean;
};

export type PushTransportState = {
  mode: PushMode;
  activeTransport: ActiveTransportKind;
  fcmConfigured: boolean;
  fallbackReason: string | null;
  lastProbeAt: number | null;
  supported: boolean;
  batteryExempt: boolean;
};

export interface PushTransport {
  readonly kind: Exclude<ActiveTransportKind, "off">;
  start(): Promise<void>;
  stop(): Promise<void>;
  isActive(): boolean;
}

export interface OptionalFcmAdapter {
  readonly isConfigured: boolean;
  readonly platform?: PushPlatform;
  getToken(): Promise<string | null>;
}

export const NOOP_FCM_ADAPTER: OptionalFcmAdapter = {
  isConfigured: false,
  getToken: async () => null,
};

export type ExpoNotificationsLike = {
  getPermissionsAsync?: () => Promise<{ granted?: boolean; status?: string }>;
  requestPermissionsAsync?: () => Promise<{ granted?: boolean; status?: string }>;
  getDevicePushTokenAsync?: () => Promise<{ type?: string; data?: unknown }>;
};

export type ExpoApnsAdapterOptions = {
  /** Override for tests or custom platform checks; defaults to react-native Platform.OS. */
  platformOS?: string;
  /** Override for tests; defaults to true when not running on a known simulator. */
  isDevice?: boolean;
  /** Optional injected expo-notifications module (avoids hard runtime dependency when absent). */
  notificationsModule?: ExpoNotificationsLike | null;
};

function defaultRuntimePlatformOS(): string {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const rn = require("react-native") as { Platform?: { OS?: string } };
    return rn?.Platform?.OS ?? "web";
  } catch {
    return "web";
  }
}

function tryLoadExpoNotifications(): ExpoNotificationsLike | null {
  try {
    // Dynamic lookup: expo-notifications is an optional APNs dependency absent in Simulator/bare test builds.
    const modName = "expo-notifications";
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require(modName) as ExpoNotificationsLike;
  } catch {
    return null;
  }
}

function isNotificationPermissionGranted(res?: { granted?: boolean; status?: string } | null): boolean {
  if (!res) return false;
  return res.granted === true || res.status === "granted";
}

/**
 * D-01: Optional iOS APNs adapter backed by expo-notifications when installed and authorized.
 * Cleanly reports isConfigured = false on non-iOS, simulators, web, or builds without expo-notifications.
 */
export function createExpoApnsAdapter(options: ExpoApnsAdapterOptions = {}): OptionalFcmAdapter {
  const os = options.platformOS ?? defaultRuntimePlatformOS();
  if (os !== "ios" || options.isDevice === false) {
    return { isConfigured: false, platform: "apns", getToken: async () => null };
  }
  const mod =
    options.notificationsModule !== undefined ? options.notificationsModule : tryLoadExpoNotifications();
  if (!mod || typeof mod.getDevicePushTokenAsync !== "function") {
    return { isConfigured: false, platform: "apns", getToken: async () => null };
  }

  return {
    isConfigured: true,
    platform: "apns",
    async getToken(): Promise<string | null> {
      try {
        if (typeof mod.getPermissionsAsync === "function") {
          const current = await mod.getPermissionsAsync();
          if (!isNotificationPermissionGranted(current)) {
            if (typeof mod.requestPermissionsAsync !== "function") return null;
            const requested = await mod.requestPermissionsAsync();
            if (!isNotificationPermissionGranted(requested)) return null;
          }
        }
        const deviceToken = await mod.getDevicePushTokenAsync?.();
        if (!deviceToken || typeof deviceToken.data !== "string") return null;
        if (deviceToken.type && deviceToken.type !== "ios") return null;
        const trimmed = deviceToken.data.trim();
        return trimmed.length > 0 ? trimmed : null;
      } catch {
        return null;
      }
    },
  };
}

export class DirectWebSocketTransport implements PushTransport {
  readonly kind = "direct_ws" as const;
  private active = false;

  constructor(
    private readonly native: GdotBackgroundSyncNative | null,
    private readonly getHubUrl: () => string,
    private readonly getAccessToken: () => Promise<string | null>,
    private readonly clientVersion: string,
  ) {}

  isActive(): boolean {
    return this.active;
  }

  async start(): Promise<void> {
    if (!this.native?.isSupported()) {
      this.active = true;
      return;
    }
    const token = await this.getAccessToken();
    if (!token) {
      this.active = false;
      return;
    }
    await this.native.startService(this.getHubUrl(), token, this.clientVersion);
    this.active = true;
  }

  async stop(): Promise<void> {
    this.active = false;
    if (this.native?.isSupported()) {
      await this.native.stopService().catch(() => undefined);
    }
  }
}

export class OptionalFcmTransport implements PushTransport {
  readonly kind = "fcm" as const;
  private active = false;

  constructor(
    private readonly adapter: OptionalFcmAdapter,
    private readonly registerToken: (token: string | null, platform?: PushPlatform) => Promise<void>,
  ) {}

  get isConfigured(): boolean {
    return this.adapter.isConfigured;
  }

  isActive(): boolean {
    return this.active;
  }

  async start(): Promise<void> {
    if (!this.adapter.isConfigured) {
      this.active = false;
      return;
    }
    const token = await this.adapter.getToken();
    if (!token) {
      this.active = false;
      return;
    }
    await this.registerToken(token, this.adapter.platform);
    this.active = true;
  }

  async stop(): Promise<void> {
    this.active = false;
  }
}

export type PushApiClient = {
  setPushToken: (token: string | null, platform?: PushPlatform) => Promise<void>;
  probePush: () => Promise<PushProbeResult>;
};

export type PushFallbackControllerDeps = {
  api: PushApiClient;
  getHubUrl: () => string;
  getAccessToken: () => Promise<string | null>;
  /**
   * N4-09 Option 3: narrow-scope (scope: notify) token for locked background WebSocket sync.
   * Falls back to getAccessToken only if omitted (legacy tests).
   */
  getNotifyToken?: () => Promise<string | null>;
  clientVersion: string;
  onSwitchoverSync?: () => Promise<void> | void;
  nativeModule?: GdotBackgroundSyncNative | null;
  fcmAdapter?: OptionalFcmAdapter;
  probeTimeoutMs?: number;
  storageKey?: string;
  /** Override legacy global key for one-time SEC-31 migration (defaults to gdot_push_mode_v1 when storageKey is omitted). */
  legacyStorageKey?: string | null;
  storage?: Pick<typeof AsyncStorage, "getItem" | "setItem"> & Partial<Pick<typeof AsyncStorage, "removeItem">>;
};

export const LEGACY_PUSH_MODE_STORAGE_KEY = "gdot_push_mode_v1";
export const PUSH_MODE_STORAGE_PREFIX = "gdot.push.mode.";

/** SEC-31: per-profile AsyncStorage key for push transport mode (auto/direct/off). */
export function pushModeStorageKey(
  profilePrefix: string = activeNames().asyncPrefix(PUSH_MODE_STORAGE_PREFIX),
): string {
  return `${profilePrefix}v1`;
}

function isPushMode(value: string | null | undefined): value is PushMode {
  return value === "auto" || value === "direct" || value === "off";
}
const RECOVERY_STEPS_MS = [15 * 60_000, 30 * 60_000, 60 * 60_000];

export class PushFallbackController {
  private readonly native: GdotBackgroundSyncNative | null;
  private readonly directTransport: DirectWebSocketTransport;
  private readonly fcmTransport: OptionalFcmTransport;
  private readonly storageKey: string;
  private readonly legacyStorageKey: string | null;
  private migrationChecked = false;
  /** SEC-31: set once setMode() ran, so a startup loadSavedMode() that is still reading storage cannot overwrite the user's newer choice. */
  private modeSetSinceStart = false;
  private readonly storage: Pick<typeof AsyncStorage, "getItem" | "setItem"> & Partial<Pick<typeof AsyncStorage, "removeItem">>;
  private readonly probeTimeoutMs: number;
  private readonly listeners = new Set<(state: PushTransportState) => void>();

  private pendingProbes = new Map<string, () => void>();
  private recoveryStepIndex = 0;
  private state: PushTransportState;

  constructor(private readonly deps: PushFallbackControllerDeps) {
    this.native = deps.nativeModule !== undefined ? deps.nativeModule : nativeBgSync;
    this.storageKey = deps.storageKey ?? pushModeStorageKey();
    this.legacyStorageKey = deps.legacyStorageKey !== undefined
      ? deps.legacyStorageKey
      : deps.storageKey === undefined
        ? LEGACY_PUSH_MODE_STORAGE_KEY
        : null;
    this.storage = deps.storage ?? AsyncStorage;
    this.probeTimeoutMs = deps.probeTimeoutMs ?? 8_000;

    const fcmAdapter = deps.fcmAdapter ?? NOOP_FCM_ADAPTER;
    this.directTransport = new DirectWebSocketTransport(
      this.native,
      deps.getHubUrl,
      deps.getNotifyToken ?? deps.getAccessToken,
      deps.clientVersion,
    );
    this.fcmTransport = new OptionalFcmTransport(fcmAdapter, (token, platform) =>
      deps.api.setPushToken(token, platform),
    );

    this.state = {
      mode: "auto",
      activeTransport: "off",
      fcmConfigured: fcmAdapter.isConfigured,
      fallbackReason: null,
      lastProbeAt: null,
      supported: Boolean(this.native?.isSupported()),
      batteryExempt: Boolean(this.native?.isIgnoringBatteryOptimizations()),
    };
  }

  getState(): PushTransportState {
    return this.state;
  }

  getNextRecoveryIntervalMs(): number {
    const idx = Math.min(this.recoveryStepIndex, RECOVERY_STEPS_MS.length - 1);
    return RECOVERY_STEPS_MS[idx];
  }

  subscribe(listener: (state: PushTransportState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(patch: Partial<PushTransportState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }

  /** SEC-31: one-time idempotent migration from legacy global gdot_push_mode_v1 into this profile key. */
  private async migrateLegacyModeOnce(): Promise<void> {
    if (this.migrationChecked || !this.legacyStorageKey || this.legacyStorageKey === this.storageKey) return;
    this.migrationChecked = true;
    try {
      const legacy = await this.storage.getItem(this.legacyStorageKey);
      if (legacy === null) return;
      if (isPushMode(legacy)) {
        const existing = await this.storage.getItem(this.storageKey);
        if (!isPushMode(existing)) {
          await this.storage.setItem(this.storageKey, legacy);
        }
      }
      await this.storage.removeItem?.(this.legacyStorageKey);
    } catch {
      // Retry next launch if storage read/write failed transiently.
      this.migrationChecked = false;
    }
  }

  async loadSavedMode(): Promise<PushMode> {
    await this.migrateLegacyModeOnce();
    try {
      const saved = await this.storage.getItem(this.storageKey);
      if (this.modeSetSinceStart) return this.state.mode;
      if (isPushMode(saved)) {
        this.emit({ mode: saved });
        return saved;
      }
    } catch {
      // Fall back to default "auto".
    }
    return this.state.mode;
  }

  async setMode(mode: PushMode): Promise<PushTransportState> {
    this.modeSetSinceStart = true;
    try {
      await this.storage.setItem(this.storageKey, mode);
    } catch {
      // Non-fatal persistence error.
    }
    this.emit({ mode });
    return this.reconcile();
  }

  /** Called when an incoming silent FCM probe tick arrives on the device. */
  notifyProbeReceived(probeId: string): void {
    const resolve = this.pendingProbes.get(probeId);
    if (resolve) {
      this.pendingProbes.delete(probeId);
      resolve();
    }
  }

  refreshBatteryStatus(): boolean {
    const exempt = Boolean(this.native?.isIgnoringBatteryOptimizations());
    this.emit({ batteryExempt: exempt });
    return exempt;
  }

  async requestBatteryExemption(): Promise<boolean> {
    if (!this.native?.isSupported()) return false;
    const opened = await this.native.requestIgnoreBatteryOptimizations();
    this.refreshBatteryStatus();
    return opened;
  }

  /**
   * Reconcile the active transport with the selected mode, FCM availability, and end-to-end probe.
   * Safe to call on app start, network change, foreground/background transitions, or recovery timer.
   */
  async reconcile(): Promise<PushTransportState> {
    const { mode } = this.state;

    if (mode === "off") {
      await this.directTransport.stop();
      await this.fcmTransport.stop();
      await this.safeClearPushToken();
      this.emit({
        activeTransport: "off",
        fallbackReason: null,
      });
      return this.state;
    }

    if (mode === "direct") {
      await this.fcmTransport.stop();
      await this.safeClearPushToken();
      await this.directTransport.start();
      this.emit({
        activeTransport: "direct_ws",
        fallbackReason: "manual_direct_mode",
      });
      return this.state;
    }

    // mode === "auto"
    if (!this.fcmTransport.isConfigured) {
      await this.directTransport.start();
      this.emit({
        activeTransport: "direct_ws",
        fcmConfigured: false,
        fallbackReason: "fcm_not_configured",
        lastProbeAt: Date.now(),
      });
      return this.state;
    }

    // FCM is configured on the client: register token and run end-to-end probe.
    try {
      await this.fcmTransport.start();
      const probe = await this.deps.api.probePush();
      const now = Date.now();

      if (!probe.fcmConfigured) {
        return await this.activateFallback("fcm_not_configured", false, now);
      }
      if (!probe.fcmReachable || !probe.probeId) {
        return await this.activateFallback(probe.reason ?? "server_fcm_unreachable", true, now);
      }

      const received = await this.waitForProbe(probe.probeId);
      if (!received) {
        return await this.activateFallback("client_fcm_timeout", true, now);
      }

      // End-to-end FCM works! Stop foreground service to save battery.
      this.recoveryStepIndex = 0;
      await this.directTransport.stop();
      this.emit({
        activeTransport: "fcm",
        fcmConfigured: true,
        fallbackReason: null,
        lastProbeAt: now,
      });
      return this.state;
    } catch {
      return await this.activateFallback("probe_request_failed", true, Date.now());
    }
  }

  /** Stop foreground service, cancel all notifications, and clear server push token (sign-out / duress wipe). */
  async stopAndClear(): Promise<void> {
    this.pendingProbes.clear();
    await this.directTransport.stop();
    await this.fcmTransport.stop();
    await this.safeClearPushToken();
    await this.storage.removeItem?.(this.storageKey)?.catch(() => undefined);
    if (this.native?.isSupported()) {
      await this.native.cancelAllNotifications().catch(() => undefined);
    }
    this.emit({
      activeTransport: "off",
      fallbackReason: null,
    });
  }

  private async activateFallback(
    reason: string,
    fcmConfigured: boolean,
    probedAt: number,
  ): Promise<PushTransportState> {
    this.recoveryStepIndex = Math.min(this.recoveryStepIndex + 1, RECOVERY_STEPS_MS.length - 1);
    await this.directTransport.start();
    // Trigger immediate inbox sync so zero messages are lost during switchover.
    if (this.deps.onSwitchoverSync) {
      await Promise.resolve(this.deps.onSwitchoverSync()).catch(() => undefined);
    }
    this.emit({
      activeTransport: "direct_ws",
      fcmConfigured,
      fallbackReason: reason,
      lastProbeAt: probedAt,
    });
    return this.state;
  }

  private waitForProbe(probeId: string): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingProbes.delete(probeId);
        resolve(false);
      }, this.probeTimeoutMs);

      this.pendingProbes.set(probeId, () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  private async safeClearPushToken(): Promise<void> {
    try {
      const token = await this.deps.getAccessToken();
      if (token) {
        await this.deps.api.setPushToken(null);
      }
    } catch {
      // Best-effort clear when offline or unauthenticated.
    }
  }
}
