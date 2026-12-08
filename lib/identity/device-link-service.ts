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
import { openDeviceName } from "./device-list";
import type { IDeviceListStore } from "./device-list-store";
import { revealUskSeed } from "./account-setup";
import { zeroize } from "./bytes";
import { verifiedOwnChain } from "./device-linking";
import type { HardwareKeys } from "./hardware-keys";
import type { IOwnIdentityStore } from "./own-identity-store";
import type { HwLevel } from "./types";

export type OwnDeviceView = {
  deviceId: string;
  name: string | null;
  hwLevel: HwLevel;
  state: "ACTIVE" | "PENDING";
  activatesAt: number | null;
  isThisDevice: boolean;
};

export type DeviceLinkState = {
  loaded: boolean;
  thisDevice: OwnDeviceView | null;
  devices: OwnDeviceView[];
  /** Other own devices still pending (the veto banner). */
  pendingOthers: OwnDeviceView[];
  cosignRequests: CosignRequestDto[];
  /** True when this device holds the account's USK (device names readable). */
  hasUsk: boolean;
  error: string | null;
};

const INITIAL: DeviceLinkState = {
  loaded: false,
  thisDevice: null,
  devices: [],
  pendingOthers: [],
  cosignRequests: [],
  hasUsk: false,
  error: null,
};

export type DeviceLinkServiceDeps = {
  accountsApi: Pick<AccountsApi, "getDeviceLists">;
  linkApi: Pick<LinkSessionsApi, "cosignRequests">;
  ownIdentityStore: IOwnIdentityStore;
  deviceListStore: IDeviceListStore;
  hardwareKeys: HardwareKeys;
  /** Group parity on activation (SyncService.catchUpAllGroups). */
  catchUpGroups: () => Promise<unknown>;
  /** USK request (OwnDeviceControl.requestUskIfMissing). */
  requestUsk: () => Promise<number>;
  /** Step 9: ask our other devices for the contacts we verified (ContactTrustService.requestSync). */
  requestContactSync?: () => Promise<unknown>;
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
    const own = await this.d.ownIdentityStore.get();
    if (!own) {
      this.reset();
      return;
    }
    let result;
    try {
      result = await verifiedOwnChain({ accountsApi: this.d.accountsApi, own, now: this.d.now }, { requireActive: false });
    } catch (e) {
      this.store.setState({ loaded: true, error: e instanceof Error ? e.message : String(e) });
      return;
    }
    const { chain, state } = result;
    const latest = await this.d.deviceListStore.latest(own.userId);
    for (const s of chain) {
      if (!latest || s.list.version > latest.signed.list.version) await this.d.deviceListStore.save(own.userId, s, this.now());
    }
    let seed: Uint8Array | null = null;
    if (own.uskPrivateWrapped.length > 0) {
      try {
        seed = await revealUskSeed(this.d.hardwareKeys, own);
      } catch {
        seed = null;
      }
    }
    const devices: OwnDeviceView[] = state.devices.map((x) => ({
      deviceId: x.deviceId,
      name: seed ? openDeviceName(seed, x.deviceId, x.encName) : null,
      hwLevel: x.hwLevel,
      state: x.effectiveState,
      activatesAt: x.effectiveState === "PENDING" ? x.activatesAt : null,
      isThisDevice: x.deviceId === own.deviceId,
    }));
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
      hasUsk: own.uskPrivateWrapped.length > 0,
      error: null,
    });

    if (state.nextActivationAt !== null) this.schedule(state.nextActivationAt);
    else this.cancelTimer();

    if (thisDevice?.state === "PENDING") {
      this.wasPending = true;
    } else if (thisDevice?.state === "ACTIVE") {
      // A linked device (not the account's first one), once it is ACTIVE — after the 48 h wait or
      // instantly: share our group sender keys with every member device and ask for theirs, once
      // per device (group parity; also when the app was closed at activation time).
      const entry = state.devices.find((x) => x.deviceId === own.deviceId);
      const linked = this.wasPending || (entry?.addedInVersion ?? 1) > 1;
      this.wasPending = false;
      if (linked && !(await this.caughtUp(own.deviceId))) {
        try {
          await this.d.catchUpGroups();
          await this.d.requestContactSync?.();
          await this.markCaughtUp(own.deviceId);
        } catch {
          // Retried on the next refresh.
        }
      }
      if (own.uskPrivateWrapped.length === 0 && this.now() - this.lastUskRequestAt >= USK_REQUEST_INTERVAL_MS) {
        this.lastUskRequestAt = this.now();
        await this.d.requestUsk().catch(() => 0);
      }
    }
  }

  /** SignalR push. */
  handleEvent(_ev: IdentityEvent): void {
    void this.refresh();
  }
}
