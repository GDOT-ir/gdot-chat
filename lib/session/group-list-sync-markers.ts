import type { GroupSummary } from "@/lib/api/groups-api";

/**
 * 2A: decides which groups a Chats-list refresh must re-sync.
 *
 * GET /groups summaries carry no membership version / epoch / chain head. The change signal is
 * therefore a stable content key of every summary field (lastActivityAt included). Any difference
 * since the last successful list sync re-syncs that group. Membership changes that leave every
 * summary field untouched are covered by realtime membership events, reconnects and the periodic
 * fallback, all of which force a sync.
 *
 * Markers live in memory for this session only: after a restart / lock the first refresh syncs
 * every group, so a marker can never make us skip verification across sessions.
 */
export const GROUP_LIST_FULL_SYNC_INTERVAL_MS = 5 * 60_000;

export function groupSummarySyncKey(s: GroupSummary): string {
  return JSON.stringify([
    s.id,
    s.encryptedMetadataBase64 ?? null,
    s.createdByUserId,
    s.createdAt,
    s.lastActivityAt,
    s.memberCount,
    s.myRole,
    s.homeServerDomain ?? null,
  ]);
}

export class GroupListSyncMarkers {
  private readonly markers = new Map<string, string>();
  private lastFullSyncAt: number | null = null;
  private forceNext = true;
  private sawDisconnect = false;
  private generation = 0;
  private readonly groupGenerations = new Map<string, number>();

  constructor(private readonly fullSyncIntervalMs = GROUP_LIST_FULL_SYNC_INTERVAL_MS) {}

  /** Realtime reconnect (or any gap where events may have been missed). */
  invalidateAll(): void {
    this.forceNext = true;
  }

  /** Feed realtime connection state; a connect that follows a disconnect forces the next sync. */
  noteConnection(connected: boolean): void {
    if (!connected) this.sawDisconnect = true;
    else if (this.sawDisconnect) {
      this.sawDisconnect = false;
      this.forceNext = true;
    }
  }

  invalidateGroup(groupId: string): void {
    this.markers.delete(groupId);
    this.groupGenerations.set(groupId, (this.groupGenerations.get(groupId) ?? 0) + 1);
  }

  /** Changes whenever this group's marker (or all markers) is invalidated. */
  revision(groupId: string): string {
    return this.generation + ":" + (this.groupGenerations.get(groupId) ?? 0);
  }

  clear(): void {
    this.markers.clear();
    this.generation += 1;
    this.lastFullSyncAt = null;
    this.forceNext = true;
  }

  /** True when every listed group must be synced regardless of its marker. */
  fullSyncDue(now: number): boolean {
    if (this.forceNext || this.lastFullSyncAt == null) return true;
    return now - this.lastFullSyncAt >= this.fullSyncIntervalMs;
  }

  needsSync(s: GroupSummary, fullDue: boolean): boolean {
    if (fullDue) return true;
    const prev = this.markers.get(s.id);
    return prev === undefined || prev !== groupSummarySyncKey(s);
  }

  recordSynced(s: GroupSummary): void {
    this.markers.set(s.id, groupSummarySyncKey(s));
  }

  noteFullSync(now: number, fullDue: boolean): void {
    if (!fullDue) return;
    this.forceNext = false;
    this.lastFullSyncAt = now;
  }
}
