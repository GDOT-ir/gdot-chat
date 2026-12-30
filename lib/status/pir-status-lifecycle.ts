import type { IProfilePhotoStore } from "@/lib/db/profile-photo-store";
import type { LockShutdownDeps } from "@/lib/session/lock-shutdown";
import {
  type StatusKeyProvider,
} from "./pir-status-types";
import { PirStatusControllerState } from "./pir-status-scheduler";

export type SimpleAppState = "active" | "background" | "inactive" | "unknown" | "extension";

export interface AppStateSubscription {
  remove(): void;
}

export type AppStateSubscriber = (listener: (nextState: SimpleAppState) => void) => AppStateSubscription;

export interface PirStatusLifecycleCallbacks {
  onDeleteOwnSlot?: () => Promise<void>;
  onPublishOffline?: () => Promise<void>;
}

/**
 * Read-only adapter that pulls real 32-byte profile keys from IProfilePhotoStore.
 * Never falls back to a fixed test key in production: returns null until a real key exists.
 */
export function createProfilePhotoStatusKeyProvider(
  store: Pick<IProfilePhotoStore, "getOwn" | "getPeer">,
): StatusKeyProvider {
  return {
    async getOwnProfileKey(): Promise<Uint8Array | null> {
      const own = await store.getOwn();
      return own.profileKey && own.profileKey.length === 32 ? own.profileKey : null;
    },
    async getContactProfileKey(userId: string): Promise<Uint8Array | null> {
      const peer = await store.getPeer(userId);
      return peer?.profileKey && peer.profileKey.length === 32 ? peer.profileKey : null;
    },
  };
}

/**
 * Non-UI lifecycle controller connecting PirStatusControllerState to:
 * - AppState background/foreground transitions
 * - App lock teardown (clears in-memory decrypted statuses, pauses polling)
 * - Duress wipe (clears cache, disables state, best-effort deletes own server slot)
 */
export class PirStatusLifecycleController {
  private appStateSub: AppStateSubscription | null = null;
  private locked = false;
  private backgrounded = false;

  constructor(
    public readonly state: PirStatusControllerState,
    private readonly callbacks: PirStatusLifecycleCallbacks = {},
  ) {}

  isLocked(): boolean { return this.locked; }
  isBackgrounded(): boolean { return this.backgrounded; }
  canPoll(): boolean { return !this.locked && !this.backgrounded && this.state.canPollNow(); }

  attachAppState(subscribe: AppStateSubscriber): void {
    this.detachAppState();
    this.appStateSub = subscribe((nextState) => {
      void this.handleAppStateChange(nextState);
    });
  }

  detachAppState(): void {
    if (this.appStateSub) {
      this.appStateSub.remove();
      this.appStateSub = null;
    }
  }

  async handleAppStateChange(nextState: SimpleAppState): Promise<void> {
    if (nextState === "active") {
      this.backgrounded = false;
      return;
    }
    this.backgrounded = true;
    this.state.clearLiveMemory();
    if (this.callbacks.onPublishOffline) {
      try {
        await this.callbacks.onPublishOffline();
      } catch {
        // Best-effort offline heartbeat on backgrounding.
      }
    }
  }

  onLock(): void {
    this.locked = true;
    this.state.clearLiveMemory();
  }

  onUnlock(): void {
    this.locked = false;
  }

  async onDuressWipe(): Promise<void> {
    this.locked = true;
    this.state.setFeatureEnabled(false);
    this.state.clearLiveMemory();
    if (this.callbacks.onDeleteOwnSlot) {
      try {
        await this.callbacks.onDeleteOwnSlot();
      } catch {
        // Best-effort server slot wipe; never block duress flow.
      }
    }
  }

  wrapLockShutdown(deps: LockShutdownDeps): LockShutdownDeps {
    const originalPreClose = deps.preClose;
    return {
      ...deps,
      preClose: async () => {
        this.onLock();
        if (originalPreClose) {
          await originalPreClose();
        }
      },
    };
  }
}
