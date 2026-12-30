import { getPirStatusRuntime, usePirStatusStore } from "@/stores/pir-status-store";
import { useSettingsStore } from "@/stores/settings-store";
import { PirStatusClient, type PirNativeCryptoAdapter, type PirTransportAdapter } from "./pir-status-client";
import type { PirStatusDistributionManager } from "./pir-status-distribution";
import type { SimpleAppState } from "./pir-status-lifecycle";
import {
  PIR_STATUS_MAX_CONCURRENCY,
  type PirContactTarget,
  type StatusKeyProvider,
  type StatusVisibility,
} from "./pir-status-types";

export interface PirStatusServiceDeps {
  crypto: PirNativeCryptoAdapter | null;
  transport: PirTransportAdapter;
  keys: StatusKeyProvider;
  getContacts: () => readonly PirContactTarget[];
  distribution?: PirStatusDistributionManager;
  maxConcurrency?: number;
  clock?: () => number;
}

export class PirStatusService {
  private readonly client: PirStatusClient | null;

  constructor(private readonly deps: PirStatusServiceDeps) {
    const { state } = getPirStatusRuntime();
    this.client = deps.crypto
      ? new PirStatusClient(
          state,
          deps.crypto,
          deps.transport,
          deps.keys,
          deps.maxConcurrency ?? PIR_STATUS_MAX_CONCURRENCY,
          deps.clock ?? (() => Date.now()),
          (entry) => usePirStatusStore.getState().recordStatus(entry),
          {
            onServerSlotObserved: (idx) => this.deps.distribution?.reconcileServerSlotIndex(idx, this.currentVisibility()),
            shouldSkipPublish: () => this.deps.distribution?.hasPendingSlotDelete() ?? false,
          },
        )
      : null;
  }

  getContacts(): readonly PirContactTarget[] {
    return this.deps.distribution ? this.deps.distribution.getContacts() : this.deps.getContacts();
  }

  private currentVisibility(): StatusVisibility {
    return useSettingsStore.getState().onlineStatusVisibility;
  }

  private syncStartOrStop(): void {
    const { lifecycle } = getPirStatusRuntime();
    if (lifecycle.canPoll()) {
      this.client?.startPolling(() => this.getContacts());
    } else {
      this.client?.stopPolling();
    }
  }

  handleUnlock(): void {
    const persisted = this.currentVisibility();
    usePirStatusStore.getState().setVisibility(persisted);
    usePirStatusStore.getState().handleUnlock();
    if (this.deps.distribution) {
      void this.deps.distribution
        .hydrate()
        .then(() => this.deps.distribution!.flushPending(persisted))
        .then(() => (persisted === "contacts" ? this.deps.distribution!.ensureAndDistribute(persisted) : undefined))
        .catch(() => undefined);
    }
    this.syncStartOrStop();
  }

  handleLock(): void {
    usePirStatusStore.getState().handleLock();
    if (this.client?.hasActiveSession()) {
      void this.client.closeSession();
    } else {
      this.client?.stopPolling();
    }
  }

  handleAppState(next: SimpleAppState): void {
    usePirStatusStore.getState().handleAppState(next);
    if (next === "active") {
      this.syncStartOrStop();
    } else if (this.client?.hasActiveSession()) {
      void this.client.closeSession();
    } else {
      this.client?.stopPolling();
    }
  }

  setVisibility(next: StatusVisibility): void {
    useSettingsStore.getState().setOnlineStatusVisibility(next);
    usePirStatusStore.getState().setVisibility(next);
    if (next === "nobody") {
      this.client?.stopPolling();
      if (this.client?.hasActiveSession()) {
        void this.client.closeSession();
      }
      if (this.deps.distribution) {
        void this.deps.distribution.rotate("nobody").catch(() => undefined);
      } else {
        void this.client?.deleteOwnSlot();
      }
    } else {
      if (this.deps.distribution) {
        void this.deps.distribution.ensureAndDistribute("contacts").catch(() => undefined);
      }
      this.syncStartOrStop();
    }
  }

  async handleIncomingControl(
    plaintext: string,
    ctx: { senderUserId?: string; senderDeviceId: string; channel: "direct" | "group"; groupId?: string },
  ): Promise<boolean> {
    if (!this.deps.distribution) return false;
    return await this.deps.distribution.handleIncomingControl(plaintext, ctx);
  }

  async handleStrangerRevocation(
    plaintext: string,
    ctx: { senderUserId?: string; senderDeviceId: string },
  ): Promise<boolean> {
    if (!this.deps.distribution) return false;
    return await this.deps.distribution.handleStrangerRevocation(plaintext, ctx);
  }

  async hasCachedPeerStatus(userId: string): Promise<boolean> {
    if (!this.deps.distribution) return false;
    return await this.deps.distribution.hasCachedPeerStatus(userId);
  }

  async onContactBlocked(userId: string): Promise<void> {
    if (!this.deps.distribution) return;
    await this.deps.distribution.onContactBlocked(userId, this.currentVisibility());
  }

  async onContactUnblocked(userId: string): Promise<void> {
    if (!this.deps.distribution) return;
    await this.deps.distribution.onContactUnblocked(userId, this.currentVisibility());
  }

  async onOwnDeviceRemoved(deviceId: string): Promise<void> {
    if (!this.deps.distribution) return;
    await this.deps.distribution.onOwnDeviceRemoved(deviceId, this.currentVisibility());
  }

  async onAccessPossiblyLost(userId: string): Promise<void> {
    if (!this.deps.distribution) return;
    await this.deps.distribution.onAccessPossiblyLost(userId, this.currentVisibility());
  }

  async onPeerBecameEligible(userId: string): Promise<void> {
    if (!this.deps.distribution) return;
    await this.deps.distribution.onPeerBecameEligible(userId, this.currentVisibility());
  }

  async flushPending(): Promise<void> {
    if (!this.deps.distribution) return;
    await this.deps.distribution.flushPending(this.currentVisibility());
  }

  async teardownOnSignOut(): Promise<void> {
    usePirStatusStore.getState().handleLock();
    if (this.client) {
      await this.client.closeSession();
      await this.client.deleteOwnSlot();
    }
    if (this.deps.distribution) {
      await this.deps.distribution.clearAll();
    }
  }
}
