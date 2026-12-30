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
}

/**
 * Coordinates pending envelope fetch/dispatch, transient backoff, deferred pulls,
 * and group membership/sender-key catch-up.
 */
export class SyncFetchAndAck {
  private transientBackoffUntil = 0;

  constructor(private readonly host: FetchAndAckHost) {}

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
      const retryDelayMs =
        e instanceof ApiError && e.status === 429 && typeof e.retryAfterMs === "number"
          ? e.retryAfterMs
          : 5_000;
      this.transientBackoffUntil = this.host.clock() + retryDelayMs;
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
