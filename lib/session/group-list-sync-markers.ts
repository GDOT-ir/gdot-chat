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

export type GroupSyncPageInfo = {
  /** Cursor returned by GET /groups; null only on the final page. */
  nextCursor: string | null | undefined;
  /** Cursor used to fetch this page; omitted for the first page. */
  after?: string;
};

type PageChain = {
  generation: number;
  cycle: number;
  startedAt: number;
  full: boolean;
  ok: boolean;
  pending: boolean;
  nextCursor: string | null;
};

export type GroupListSyncRun = {
  readonly fullDue: boolean;
  readonly chain: PageChain;
};

export class GroupListSyncMarkers {
  private readonly markers = new Map<string, { key: string; cycle: number }>();
  private lastFullSyncAt: number | null = null;
  private forceNext = true;
  private sawDisconnect = false;
  private generation = 0;
  private cycle = 0;
  private cycleStartedAt: number | null = null;
  private pageChain: PageChain | null = null;
  private readonly groupGenerations = new Map<string, number>();

  constructor(private readonly fullSyncIntervalMs = GROUP_LIST_FULL_SYNC_INTERVAL_MS) {}

  /** Realtime reconnect (or any gap where events may have been missed). */
  invalidateAll(): void {
    this.forceNext = true;
    this.generation += 1;
    this.cycle += 1;
    this.cycleStartedAt = null;
    this.pageChain = null;
  }

  /** Feed realtime connection state; a connect that follows a disconnect forces the next sync. */
  noteConnection(connected: boolean): void {
    if (!connected) this.sawDisconnect = true;
    else if (this.sawDisconnect) {
      this.sawDisconnect = false;
      this.invalidateAll();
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

  currentGeneration(): number {
    return this.generation;
  }

  clear(): void {
    this.markers.clear();
    this.invalidateAll();
    this.lastFullSyncAt = null;
  }

  /** True when every listed group must be synced regardless of its marker. */
  fullSyncDue(now: number): boolean {
    if (this.forceNext || this.lastFullSyncAt == null) return true;
    return now - this.lastFullSyncAt >= this.fullSyncIntervalMs;
  }

  needsSync(s: GroupSummary, fullDue: boolean, paged = false): boolean {
    const prev = this.markers.get(s.id);
    if (fullDue && !paged) return true;
    if (prev === undefined || prev.key !== groupSummarySyncKey(s)) return true;
    // A paginated full sync may reuse groups already verified in the same full-sync cycle.
    return fullDue && prev.cycle !== this.cycle;
  }

  recordSynced(s: GroupSummary): void {
    this.markers.set(s.id, { key: groupSummarySyncKey(s), cycle: this.cycle });
  }

  noteFullSync(now: number, fullDue: boolean, startGeneration: number = this.generation): void {
    if (!fullDue || startGeneration !== this.generation) return;
    this.forceNext = false;
    this.lastFullSyncAt = now;
    this.cycleStartedAt = null;
  }

  /** Start tracking one complete list or one page of a paginated list. */
  beginListSync(now: number, page?: GroupSyncPageInfo): GroupListSyncRun {
    const fullDue = this.fullSyncDue(now);
    if (fullDue) {
      const expired =
        this.cycleStartedAt === null ||
        now < this.cycleStartedAt ||
        now - this.cycleStartedAt >= this.fullSyncIntervalMs;
      if (!page || expired) {
        this.cycle += 1;
        this.cycleStartedAt = now;
      }
    }

    let chain: PageChain;
    if (page?.after != null) {
      const prev = this.pageChain;
      const continues =
        prev !== null &&
        !prev.pending &&
        prev.nextCursor === page.after &&
        prev.generation === this.generation &&
        prev.cycle === this.cycle;
      chain = {
        generation: this.generation,
        cycle: this.cycle,
        startedAt: continues ? prev.startedAt : now,
        full: continues && prev.full,
        ok: continues && prev.ok,
        pending: true,
        nextCursor: page.nextCursor ?? null,
      };
    } else {
      chain = {
        generation: this.generation,
        cycle: this.cycle,
        startedAt: now,
        full: fullDue,
        ok: true,
        pending: true,
        nextCursor: page?.nextCursor ?? null,
      };
    }
    this.pageChain = chain;
    return { fullDue, chain };
  }

  /** Only the final page of a successful, uninterrupted sequence completes a full sync. */
  finishListSync(run: GroupListSyncRun, ok: boolean): void {
    const chain = run.chain;
    chain.pending = false;
    chain.ok = chain.ok && ok;
    if (this.pageChain !== chain) return;
    if (chain.nextCursor !== null) return;
    this.pageChain = null;
    if (chain.ok && chain.cycle === this.cycle) {
      this.noteFullSync(chain.startedAt, chain.full, chain.generation);
    }
  }
}
