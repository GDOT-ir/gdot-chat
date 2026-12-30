import { devWarn } from "@/lib/ui/logger";
import { isDevicePendingError } from "@/lib/api/api-client";
import type { SignalRClient } from "@/lib/api/signalr-client";
import {
  ENABLE_SIGNALR,
  SYNC_POLL_INTERVAL_MS,
  SYNC_PULL_DEBOUNCE_MS,
} from "@/lib/config";
import type { SignalService } from "@/lib/crypto/signal-service";
import { isQuietDbCancel } from "@/lib/db/db-errors";
import type { MediaTransferService } from "@/lib/media/media-transfer";
import { runAfterInteractions } from "@/lib/session/after-interactions";
import { appLockStore } from "@/lib/session/app-lock-store";
import { isOfflineToken, type AuthStore } from "@/lib/session/auth-store";
import type { DeferredHandle } from "@/lib/session/deferred-handle";
import { decideSyncTransport } from "@/lib/session/sync-transport-policy";

export interface TransportControllerHost {
  signalr: SignalRClient;
  signalService: SignalService;
  authStore: AuthStore;
  getMediaTransfer: () => MediaTransferService | null;
  isStarted: () => boolean;
  isStopped: () => boolean;
  isAppInForeground: () => boolean;
  setSignalRConnected: (connected: boolean) => void;
  pullPending: () => Promise<void>;
}

/**
 * Manages SignalR transport policy, fallback polling, debounced pull triggers,
 * and deferred post-unlock startup work (pre-key replenish, interrupted media resume).
 */
export class SyncTransportController {
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pullDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private applyingTransport = false;
  private deferredStartup: DeferredHandle | null = null;
  private deferredStartupRun: Promise<void> | null = null;
  private releaseDeferredStartup: (() => void) | null = null;

  constructor(private readonly host: TransportControllerHost) {}

  schedulePullPending(): void {
    this.clearPullDebounce();
    this.pullDebounceTimer = setTimeout(() => {
      this.pullDebounceTimer = null;
      void this.host.pullPending();
    }, SYNC_PULL_DEBOUNCE_MS);
  }

  clearPullDebounce(): void {
    if (this.pullDebounceTimer) {
      clearTimeout(this.pullDebounceTimer);
      this.pullDebounceTimer = null;
    }
  }

  stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  startPolling(): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      void this.onPollTick();
    }, SYNC_POLL_INTERVAL_MS);
  }

  private async onPollTick(): Promise<void> {
    void this.host.pullPending();
    if (
      ENABLE_SIGNALR &&
      this.host.isAppInForeground() &&
      this.host.isStarted() &&
      !this.host.signalr.isConnected()
    ) {
      try {
        await this.host.signalr.connect();
      } catch {
        /* poll continues */
      }
    }
  }

  async applyTransportPolicy(opts?: { syncIfConnected?: boolean }): Promise<void> {
    if (this.applyingTransport) return;
    this.applyingTransport = true;
    try {
      if (!this.host.isStarted()) {
        this.stopPolling();
        await this.host.signalr.disconnect();
        this.host.setSignalRConnected(false);
        return;
      }

      const accessToken = await this.host.authStore.getAccessToken();
      const hasValidToken = Boolean(accessToken) && !isOfflineToken(accessToken);
      const decision = decideSyncTransport({
        enableSignalR: ENABLE_SIGNALR,
        signalRConnected: this.host.signalr.isConnected(),
        appInForeground: this.host.isAppInForeground(),
        hasValidToken,
      });

      if (decision.shouldPoll) this.startPolling();
      else this.stopPolling();

      if (decision.shouldConnectSignalR) {
        if (!this.host.signalr.isConnected()) {
          try {
            await this.host.signalr.connect();
          } catch {
            if (__DEV__) devWarn("[SyncService] SignalR connect failed");
            this.host.setSignalRConnected(false);
            this.startPolling();
          }
        }
        if (opts?.syncIfConnected && this.host.signalr.isConnected()) {
          this.schedulePullPending();
        }
      } else {
        await this.host.signalr.disconnect();
        this.host.setSignalRConnected(false);
      }
    } finally {
      this.applyingTransport = false;
    }
  }

  scheduleDeferredStartup(): void {
    this.cancelDeferredStartup();
    const run = new Promise<void>((resolve) => {
      this.releaseDeferredStartup = resolve;
    });
    this.deferredStartupRun = run;
    const finish = () => {
      if (this.deferredStartupRun !== run) return;
      this.deferredStartupRun = null;
      this.releaseDeferredStartup?.();
      this.releaseDeferredStartup = null;
    };
    const handle = runAfterInteractions(() => {
      if (this.deferredStartup === handle) this.deferredStartup = null;
      if (!this.host.isStarted() || this.host.isStopped() || !appLockStore.isUnlocked) {
        finish();
        return;
      }
      void this.runDeferredStartupWork().finally(finish);
    });
    this.deferredStartup = handle;
  }

  private async runDeferredStartupWork(): Promise<void> {
    const alive = () =>
      this.host.isStarted() && !this.host.isStopped() && appLockStore.isUnlocked;
    try {
      if (typeof this.host.signalService.replenishLocalPreKeysOnStartup === "function") {
        await this.host.signalService.replenishLocalPreKeysOnStartup();
      } else {
        await this.host.signalService.replenishLocalPreKeysIfNeeded();
      }
    } catch (e) {
      if (!isQuietDbCancel(e) && !isDevicePendingError(e) && alive()) {
        devWarn(
          "[SyncService] startup pre-key replenish failed",
          e instanceof Error ? e.message : e,
        );
      }
    }
    if (!alive()) return;
    try {
      await this.host.getMediaTransfer()?.resumeInterrupted();
    } catch (e) {
      if (!isQuietDbCancel(e) && __DEV__) {
        devWarn(
          "[SyncService] resumeInterrupted failed",
          e instanceof Error ? e.message : e,
        );
      }
    }
  }

  cancelDeferredStartup(): void {
    const handle = this.deferredStartup;
    this.deferredStartup = null;
    if (!handle) return;
    handle.cancel();
    this.deferredStartupRun = null;
    this.releaseDeferredStartup?.();
    this.releaseDeferredStartup = null;
  }

  async waitForDeferredStartup(): Promise<void> {
    if (this.deferredStartupRun) {
      await this.deferredStartupRun.catch(() => undefined);
    }
  }

  async whenStartupIdle(): Promise<void> {
    for (let round = 0; round < 20; round++) {
      if (!this.deferredStartup && !this.deferredStartupRun) return;
      if (this.deferredStartupRun) {
        await this.deferredStartupRun.catch(() => undefined);
      } else {
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
      }
    }
  }
}
