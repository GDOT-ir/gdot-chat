/**
 * Step 8 client state for linked devices: this device's own state (PENDING until when?), other
 * own devices that are pending (veto banner), and co-sign requests. Driven by SignalR
 * (DeviceListChanged / PendingDeviceAdded / CosignRequested), app start and a timer at the
 * activation time; every refresh re-verifies the MIK-pinned chain.
 *
 * When THIS device turns ACTIVE: group parity (share our sender keys, ask everybody else's) and
 * the USK request over the own-device Signal session.
 */
import { createStore } from "zustand/vanilla";

import type { AccountsApi } from "@/lib/api/accounts-api";
import type { CosignRequestDto, LinkSessionsApi } from "@/lib/api/link-sessions-api";
import type { IdentityEvent } from "@/lib/api/signalr-client";
import { endorserOf, openDeviceName } from "./device-list";
import type { IDeviceListStore } from "./device-list-store";
import { revealUskSeed } from "./account-setup";
import { bytesEqual, zeroize } from "./bytes";
import { reconcilePendingUsk, verifiedOwnChain, type UskRotatedEvent } from "./device-linking";
import type { HardwareKeys } from "./hardware-keys";
import type { IOwnIdentityStore } from "./own-identity-store";
import { extractPolicyHistory, type PolicyHistoryEntry } from "./policy-history";
import { isActiveAt } from "./signatures";
import { DEFAULT_POLICY, type DevicePolicy, type HwLevel } from "./types";
import { holdsCurrentUsk } from "./usk";

/**
 * Local pending-device check backed by the verified device list saved by completeLink/refresh.
 * Returns true only when this device is listed as PENDING and its activation time has not passed.
 * Fails open (false) when no own identity or stored device list exists yet.
 */
export async function isOwnDevicePending(deps: {
  ownIdentityStore: Pick<IOwnIdentityStore, "get">;
  deviceListStore: Pick<IDeviceListStore, "latest">;
  now?: () => number;
}): Promise<boolean> {
  const own = await deps.ownIdentityStore.get();
  if (!own) return false;
  const latest = await deps.deviceListStore.latest(own.userId);
  if (!latest) return false;
  const me = latest.signed.list.devices.find((d) => d.deviceId === own.deviceId);
  if (!me) return false;
  return !isActiveAt(me, (deps.now ?? Date.now)());
}

export type OwnDeviceView = {
  deviceId: string;
  name: string | null;
  hwLevel: HwLevel;
  state: "ACTIVE" | "PENDING";
  activatesAt: number | null;
  isThisDevice: boolean;
  /** P2-07: last app version the server saw from this device (null when unknown). */
  appVersion?: string | null;
  /** P2-12: the device that endorsed (approved) this one, null when certified by the recovery code. */
  endorserDeviceId?: string | null;
};

export type DeviceLinkState = {
  loaded: boolean;
  thisDevice: OwnDeviceView | null;
  devices: OwnDeviceView[];
  /** Other own devices still pending (the veto banner). */
  pendingOthers: OwnDeviceView[];
  cosignRequests: CosignRequestDto[];
  /** True when this device holds the account's CURRENT USK (device names readable). */
  hasUsk: boolean;
  /**
   * Phase 2 round 8: this device holds a USK that was replaced (a device was removed with the
   * recovery code while it was away). Names stay hidden until it gets the new one.
   */
  uskStale: boolean;
  /** Round 9: the account's current approval policy (from the verified latest list). */
  policy: DevicePolicy;
  /** P2-14: verified policy-change history derived from the signed own device-list chain (newest first). */
  policyHistory: PolicyHistoryEntry[];
  error: string | null;
};

const INITIAL: DeviceLinkState = {
  loaded: false,
  thisDevice: null,
  devices: [],
  pendingOthers: [],
  cosignRequests: [],
  hasUsk: false,
  uskStale: false,
  policy: DEFAULT_POLICY,
  policyHistory: [],
  error: null,
};

export type DeviceLinkServiceDeps = {
  accountsApi: Pick<AccountsApi, "getDeviceLists">;
  linkApi: Pick<LinkSessionsApi, "cosignRequests">;
  /** P2-07: own devices from GET /v1/devices/me (app versions). Optional; failures are ignored. */
  listMyDevices?: () => Promise<{ deviceId: string; appVersion?: string | null }[]>;
  ownIdentityStore: IOwnIdentityStore;
  deviceListStore: IDeviceListStore;
  hardwareKeys: HardwareKeys;
  /** Upload a fresh batch of prekeys (including Kyber-1024 PQXDH) once a linked device becomes ACTIVE. */
  replenishPreKeys?: () => Promise<unknown>;
  /** Register sealed-sender delivery access once a linked device becomes ACTIVE. */
  ensureSealedSenderRegistered?: () => Promise<unknown>;
  /** Group parity on activation (SyncService.catchUpAllGroups). */
  catchUpGroups: () => Promise<unknown>;
  /** USK request (OwnDeviceControl.requestUskIfMissing). */
  requestUsk: () => Promise<number>;
  /** Step 9: ask our other devices for the contacts we verified (ContactTrustService.requestSync). */
  requestContactSync?: () => Promise<unknown>;
  /**
   * P2-09: called when a write-ahead pending USK is promoted on sync after a crash or dropped
   * response between server accept and local save. Re-signs contact cross-signatures and pushes
   * the new USK to other own devices.
   */
  onUskRotated?: (e: UskRotatedEvent) => Promise<unknown>;
  /**
   * Remembers that group catch-up ran for a device that was linked PENDING, so it runs once even
   * when the app was closed at activation time (default: in memory only).
   */
  groupsCaughtUp?: { has(deviceId: string): Promise<boolean>; mark(deviceId: string): Promise<void> };
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (h: unknown) => void;
};

/** Max single timer (setTimeout overflows above ~24.8 days; 48 h is well below). */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** Ask own devices for the USK at most this often while it is missing. */
export const USK_REQUEST_INTERVAL_MS = 10 * 60 * 1000;

export class DeviceLinkService {
  readonly store = createStore<DeviceLinkState>(() => INITIAL);
  private timer: unknown = null;
  private wasPending = false;
  private refreshing: Promise<void> | null = null;
  private lastUskRequestAt = -Infinity;
  /** USK public key of the list we last asked for (a newly replaced USK is asked for at once). */
  private lastUskRequestFor: Uint8Array | null = null;
  private readonly caughtUpMemory = new Set<string>();

  constructor(private readonly d: DeviceLinkServiceDeps) {}

  private async caughtUp(deviceId: string): Promise<boolean> {
    if (this.caughtUpMemory.has(deviceId)) return true;
    return (await this.d.groupsCaughtUp?.has(deviceId).catch(() => false)) ?? false;
  }

  private async markCaughtUp(deviceId: string): Promise<void> {
    this.caughtUpMemory.add(deviceId);
    await this.d.groupsCaughtUp?.mark(deviceId).catch(() => undefined);
  }

  private now() {
    return (this.d.now ?? Date.now)();
  }

  reset(): void {
    this.cancelTimer();
    this.wasPending = false;
    this.lastUskRequestAt = -Infinity;
    this.lastUskRequestFor = null;
    this.store.setState(INITIAL, true);
  }

  private cancelTimer() {
    if (this.timer !== null) (this.d.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>)))(this.timer);
    this.timer = null;
  }

  private schedule(at: number) {
    this.cancelTimer();
    const ms = Math.min(Math.max(0, at - this.now()) + 1000, MAX_TIMER_MS);
    this.timer = (this.d.setTimer ?? ((fn, t) => setTimeout(fn, t)))(() => {
      this.timer = null;
      void this.refresh();
    }, ms);
  }

  /** Re-verify the chain and recompute everything. Concurrent calls share one run. */
  refresh(): Promise<void> {
    if (!this.refreshing) {
      this.refreshing = this.doRefresh().finally(() => {
        this.refreshing = null;
      });
    }
    return this.refreshing;
  }

  private async doRefresh(): Promise<void> {
    let own = await this.d.ownIdentityStore.get();
    if (!own) {
      this.reset();
      return;
    }
    let result;
    try {
      result = await verifiedOwnChain({ accountsApi: this.d.accountsApi, own, now: this.d.now }, { requireActive: false });
    } catch (e) {
      const status = (e as { status?: unknown })?.status;
      if (status === 401 || status === 403) {
        // P2-10: best-effort local device-list cache clear when the server rejects this device
        // (e.g. revoked from another phone), so old cached device names are dropped immediately.
        await this.d.deviceListStore.clear(own.userId).catch(() => undefined);
        this.cancelTimer();
        this.wasPending = false;
        this.store.setState({
          loaded: true,
          thisDevice: null,
          devices: [],
          pendingOthers: [],
          cosignRequests: [],
          hasUsk: false,
          uskStale: false,
          policy: DEFAULT_POLICY,
          policyHistory: [],
          error: e instanceof Error ? e.message : String(e),
        });
        return;
      }
      this.store.setState({ loaded: true, error: e instanceof Error ? e.message : String(e) });
      return;
    }
    const { chain, state } = result;
    const ownDeviceId = own.deviceId;
    if (!state.devices.some((x) => x.deviceId === ownDeviceId)) {
      // P2-10: this device is no longer in the verified MIK-pinned own device list (revoked/removed).
      // Do not save the chain locally; clear cached device_lists rows for own.userId and drop
      // in-memory device names so the Devices screen does not show stale names.
      await this.d.deviceListStore.clear(own.userId).catch(() => undefined);
      this.cancelTimer();
      this.wasPending = false;
      this.store.setState({
        loaded: true,
        thisDevice: null,
        devices: [],
        pendingOthers: [],
        cosignRequests: [],
        hasUsk: false,
        uskStale: false,
        policy: DEFAULT_POLICY,
        policyHistory: [],
        error: null,
      });
      return;
    }
    const latest = await this.d.deviceListStore.latest(own.userId);
    for (const s of chain) {
      if (!latest || s.list.version > latest.signed.list.version) await this.d.deviceListStore.save(own.userId, s, this.now());
    }
    const reconciled = await reconcilePendingUsk({
      ownIdentityStore: this.d.ownIdentityStore,
      own,
      latestList: state.list,
      onUskRotated: this.d.onUskRotated,
    });
    if (reconciled.outcome === "promoted") {
      own = reconciled.own;
    }
    const current = holdsCurrentUsk(own, state.list);
    let seed: Uint8Array | null = null;
    // A replaced (stale) USK cannot open the re-sealed names — don't try.
    if (current) {
      try {
        seed = await revealUskSeed(this.d.hardwareKeys, own);
      } catch {
        seed = null;
      }
    }
    const versions = new Map<string, string>();
    if (this.d.listMyDevices) {
      try {
        for (const x of await this.d.listMyDevices()) {
          if (typeof x.appVersion === "string" && x.appVersion.length > 0 && x.appVersion.length <= 32) versions.set(x.deviceId, x.appVersion);
        }
      } catch {
        // Versions are informational only; the verified device list still loads.
      }
    }
    const devices: OwnDeviceView[] = state.devices.map((x) => ({
      deviceId: x.deviceId,
      name: seed ? openDeviceName(seed, x.deviceId, x.encName) : null,
      hwLevel: x.hwLevel,
      state: x.effectiveState,
      activatesAt: x.effectiveState === "PENDING" ? x.activatesAt : null,
      isThisDevice: x.deviceId === own.deviceId,
      appVersion: versions.get(x.deviceId) ?? null,
      endorserDeviceId: endorserOf(x),
    }));
    const deviceNames = new Map<string, string | null>();
    if (seed) {
      for (const s of chain) {
        for (const d of s.list.devices) {
          if (!deviceNames.has(d.deviceId)) {
            const opened = openDeviceName(seed, d.deviceId, d.encName);
            if (opened) deviceNames.set(d.deviceId, opened);
          }
        }
      }
    }
    for (const d of devices) deviceNames.set(d.deviceId, d.name);
    const policyHistory = extractPolicyHistory(chain, { deviceNames, thisDeviceId: own.deviceId });
    if (seed) zeroize(seed);
    const thisDevice = devices.find((x) => x.isThisDevice) ?? null;
    let cosignRequests: CosignRequestDto[] = [];
    if (thisDevice?.state === "ACTIVE") {
      cosignRequests = await this.d.linkApi.cosignRequests().catch(() => []);
    }
    this.store.setState({
      loaded: true,
      thisDevice,
      devices,
      pendingOthers: devices.filter((x) => !x.isThisDevice && x.state === "PENDING"),
      cosignRequests,
      hasUsk: current,
      uskStale: !current && own.uskPrivateWrapped.length > 0,
      policy: { ...state.list.policy },
      policyHistory,
      error: null,
    });

    if (state.nextActivationAt !== null) this.schedule(state.nextActivationAt);
    else this.cancelTimer();

    if (thisDevice?.state === "PENDING") {
      this.wasPending = true;
    } else if (thisDevice?.state === "ACTIVE") {
      // A linked device (not the account's first one), once it is ACTIVE — after the waiting time or
      // instantly: share our group sender keys with every member device and ask for theirs, once
      // per device (group parity; also when the app was closed at activation time).
      const entry = state.devices.find((x) => x.deviceId === own.deviceId);
      const linked = this.wasPending || (entry?.addedInVersion ?? 1) > 1;
      this.wasPending = false;
      if (linked && !(await this.caughtUp(own.deviceId))) {
        try {
          await this.d.replenishPreKeys?.();
          await this.d.ensureSealedSenderRegistered?.();
          await this.d.catchUpGroups();
          await this.d.requestContactSync?.();
          await this.markCaughtUp(own.deviceId);
        } catch {
          // Retried on the next refresh.
        }
      }
      const newKey = !this.lastUskRequestFor || !bytesEqual(this.lastUskRequestFor, state.list.uskPublic);
      if (!current && (newKey || this.now() - this.lastUskRequestAt >= USK_REQUEST_INTERVAL_MS)) {
        this.lastUskRequestAt = this.now();
        this.lastUskRequestFor = state.list.uskPublic;
        await this.d.requestUsk().catch(() => 0);
      }
    }
  }

  /** SignalR push. */
  handleEvent(_ev: IdentityEvent): void {
    void this.refresh();
  }
}
