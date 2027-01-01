import { devWarn } from "@/lib/ui/logger";
import { ApiError } from "@/lib/api/api-client";
import type { MessagesApi } from "@/lib/api/messages-api";
import { isQuietDbCancel } from "@/lib/db/db-errors";
import type { IGroupStore } from "@/lib/db/group-store";
import type { IIdentityStore } from "@/lib/db/identity-store";
import { appLockStore } from "@/lib/session/app-lock-store";
import type { AuthStore } from "@/lib/session/auth-store";
import type { GroupSenderKeyService } from "@/lib/session/group-sender-key-service";
import type { GroupSyncService } from "@/lib/session/group-sync-service";
import type { Clock } from "@/lib/session/inbound/constants";
import type { InboundEnvelopeProcessor } from "@/lib/session/inbound/inbound-envelope-processor";

export interface FetchAndAckHost {
  messagesApi: MessagesApi;
  authStore: AuthStore;
  identityStore: IIdentityStore;
  inbound: InboundEnvelopeProcessor;
  groupStore: IGroupStore | null;
  clock: Clock;
  getGroupSenderKeyService: () => GroupSenderKeyService | null;
  getGroupSyncService: () => GroupSyncService | null;
  isOutboundInFlight: () => boolean;
  markPullDeferred: () => void;
  consumePullDeferred: () => boolean;
  isStopped: () => boolean;
  pullPending: () => Promise<void>;
  flushDueAcks?: () => Promise<void>;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

/**
 * Coordinates pending envelope fetch/dispatch, transient backoff, deferred pulls,
 * and group membership/sender-key catch-up.
 */
const BASE_RETRY_DELAY_MS = 5_000;
const MAX_RETRY_DELAY_MS = 30_000;

export class SyncFetchAndAck {
  private transientBackoffUntil = 0;
  private consecutiveFailures = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly host: FetchAndAckHost) {}

  clearRetryTimer(): void {
    if (this.retryTimer !== null) {
      const clear = this.host.clearTimer ?? ((handle: ReturnType<typeof setTimeout>) => clearTimeout(handle));
      clear(this.retryTimer);
      this.retryTimer = null;
    }
  }

  stop(): void {
    this.clearRetryTimer();
    this.transientBackoffUntil = 0;
    this.consecutiveFailures = 0;
  }

  private scheduleRetry(delayMs: number): void {
    if (this.host.isStopped() || !appLockStore.isUnlocked) return;
    this.clearRetryTimer();
    const set = this.host.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
    const handle = set(() => {
      this.retryTimer = null;
      if (this.host.isStopped() || !appLockStore.isUnlocked) return;
      void this.host.pullPending().catch(() => undefined);
    }, Math.max(0, delayMs));
    (handle as { unref?: () => void } | null)?.unref?.();
    this.retryTimer = handle;
  }

  async pullPendingInner(): Promise<void> {
    if (this.host.isOutboundInFlight()) {
      this.host.markPullDeferred();
      return;
    }
    if (!appLockStore.isUnlocked) {
      return;
    }
    const now = this.host.clock();
    if (now < this.transientBackoffUntil) {
      return;
    }
    try {
      await this.host.flushDueAcks?.();
      await this.host.inbound.expireStaleMessageRequests();
      const envelopes = await this.host.messagesApi.getPending();
      this.consecutiveFailures = 0;
      this.transientBackoffUntil = 0;
      this.clearRetryTimer();
      const localDeviceId = await this.host.authStore.getDeviceId();
      if (!localDeviceId) return;

      for (const env of envelopes) {
        try {
          await this.host.inbound.processEnvelope(env);
        } catch {
          /* processEnvelope already isolates */
        }
      }
    } catch (e) {
      if (isQuietDbCancel(e)) return;
      const msg = e instanceof Error ? e.message : String(e);
      const abortedForSend =
        this.host.isOutboundInFlight() &&
        (msg.includes("Aborted") || msg.includes("abort"));
      if (abortedForSend) {
        this.host.markPullDeferred();
        if (!this.host.isOutboundInFlight()) this.runDeferredPull();
        return;
      }
      this.consecutiveFailures += 1;
      const retryDelayMs =
        e instanceof ApiError && e.status === 429 && typeof e.retryAfterMs === "number"
          ? e.retryAfterMs
          : Math.min(BASE_RETRY_DELAY_MS * 2 ** (this.consecutiveFailures - 1), MAX_RETRY_DELAY_MS);
      this.transientBackoffUntil = this.host.clock() + retryDelayMs;
      this.scheduleRetry(retryDelayMs);
      if (__DEV__) {
        devWarn("[SyncService] pullPending failed", msg);
      }
    }
  }

  runDeferredPull(): void {
    if (this.host.isOutboundInFlight() || this.host.isStopped()) return;
    if (!this.host.consumePullDeferred()) return;
    void this.host.pullPending().catch(() => undefined);
  }

  async handleGroupMembershipChanged(payload: {
    groupId: string;
    change: string;
    actorUserId: string;
    subjectUserId?: string | null;
    at?: string | number;
  }): Promise<void> {
    const groupSync = this.host.getGroupSyncService();
    if (groupSync) {
      try {
        await groupSync.handleMembershipEvent(payload);
        return;
      } catch (e) {
        if (isQuietDbCancel(e)) throw e;
        if (__DEV__) {
          devWarn(
            "[SyncService] group sync failed; using event fallback",
            e instanceof Error ? e.message : e,
          );
        }
      }
    }
    await this.host.getGroupSenderKeyService()?.handleMembershipChanged(payload);
  }

  async catchUpAllGroups(): Promise<number> {
    const local = await this.host.identityStore.getLocalIdentity();
    const gsk = this.host.getGroupSenderKeyService();
    if (!local || !gsk) return 0;
    gsk.setLocalIdentity(local.userId, local.deviceId);
    const groupSync = this.host.getGroupSyncService();
    if (groupSync) {
      await groupSync.syncAll().catch(() => undefined);
    }
    let n = 0;
    for (const g of (await this.host.groupStore?.listGroups()) ?? []) {
      const active = (await this.host.groupStore?.listMembers(g.id, true)) ?? [];
      if (!active.some((m) => m.userId === local.userId)) continue;
      await gsk.catchUpForLinkedDevice(g.id).catch(() => undefined);
      n++;
    }
    return n;
  }

  async catchUpGroupsOnOpen(): Promise<{ groupId: string; shared: number; requested: number }[]> {
    const local = await this.host.identityStore.getLocalIdentity();
    const gsk = this.host.getGroupSenderKeyService();
    if (!local || !gsk) return [];
    gsk.setLocalIdentity(local.userId, local.deviceId);
    const joined = new Set<string>();
    const groupSync = this.host.getGroupSyncService();
    if (groupSync) {
      try {
        for (const r of await groupSync.syncAll()) {
          if (r.joined) joined.add(r.groupId);
        }
      } catch (e) {
        if (__DEV__ && !isQuietDbCancel(e)) {
          devWarn(
            "[SyncService] start group sync failed",
            e instanceof Error ? e.message : e,
          );
        }
      }
    }
    await this.host.pullPending().catch(() => undefined);
    const out: { groupId: string; shared: number; requested: number }[] = [];
    for (const g of (await this.host.groupStore?.listGroups()) ?? []) {
      if (joined.has(g.id)) continue;
      const active = (await this.host.groupStore?.listMembers(g.id, true)) ?? [];
      if (!active.some((m) => m.userId === local.userId)) continue;
      try {
        out.push({ groupId: g.id, ...(await gsk.catchUpMissing(g.id)) });
      } catch {
        // One group failing must not stop the others; the decrypt path still asks on demand.
      }
    }
    return out;
  }
}
