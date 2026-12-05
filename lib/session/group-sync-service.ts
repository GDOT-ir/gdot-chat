import type {
  GroupListPage,
  GroupMember,
  GroupSummary,
} from "@/lib/api/groups-api";
import type { IGroupStore, LocalGroup, LocalGroupMember } from "@/lib/db/group-store";
import type { Clock } from "@/lib/session/inbound/constants";
import { systemClock } from "@/lib/session/inbound/constants";

/** Subset of GroupSenderKeyService that membership sync drives. */
export type GroupSyncSenderKeys = {
  distributeOwnKey(groupId: string): Promise<void>;
  rotateOwnSenderKey(groupId: string): Promise<unknown>;
  shareOwnKeyWithUser(groupId: string, userId: string): Promise<void>;
  requestCatchUp(groupId: string): Promise<void>;
};

export type GroupSyncDeps = {
  groupsApi: {
    listMine(opts?: { limit?: number; after?: string | null }): Promise<GroupListPage>;
    listMembers(groupId: string): Promise<GroupMember[]>;
  };
  groupStore: IGroupStore;
  senderKeys: GroupSyncSenderKeys;
  localUserId: () => string | null | Promise<string | null>;
  clock?: Clock;
  pageSize?: number;
  /** Hard cap on /groups pages per syncAll (defensive). */
  maxPages?: number;
};

export type GroupSyncResult = {
  groupId: string;
  status: "synced" | "not_member" | "skipped";
  /** True when this device just became an active member locally. */
  joined: boolean;
  added: string[];
  removed: string[];
  rotated: boolean;
};

const DEFAULT_PAGE_SIZE = 50;
const DEFAULT_MAX_PAGES = 40;

function parseTime(iso: string | null | undefined, fallback: number): number {
  if (!iso) return fallback;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : fallback;
}

function isMembershipDenied(e: unknown): boolean {
  const status = (e as { status?: unknown } | null)?.status;
  return status === 403 || status === 404;
}

/**
 * BUG-01: copies server group membership (GET /groups, GET /groups/{id}/members)
 * into SQLCipher (`local_groups` / `local_group_members`) on every device —
 * not only the creator's — and drives sender-key distribution from the diff:
 *  - we just joined (created / added / first sync) → distribute own key + request others'
 *  - someone left or was removed                   → rotate own key (to remaining members)
 *  - someone was added                             → share own key with their devices
 *
 * Runs on SyncService.start(), on group-list load and on every SignalR
 * GroupMembershipChanged event (including "created"). Calls for the same group
 * are serialized.
 */
export class GroupSyncService {
  private readonly clock: Clock;
  private readonly chains = new Map<string, Promise<unknown>>();
  private syncAllInFlight: Promise<GroupSyncResult[]> | null = null;

  constructor(private readonly deps: GroupSyncDeps) {
    this.clock = deps.clock ?? systemClock;
  }

  /** Pull every group I'm in, then reconcile groups the server no longer lists. */
  syncAll(): Promise<GroupSyncResult[]> {
    if (this.syncAllInFlight) return this.syncAllInFlight;
    this.syncAllInFlight = this.syncAllInner().finally(() => {
      this.syncAllInFlight = null;
    });
    return this.syncAllInFlight;
  }

  private async syncAllInner(): Promise<GroupSyncResult[]> {
    const me = await this.deps.localUserId();
    if (!me) return [];
    const summaries = await this.listAllSummaries();
    return this.syncFromSummaries(summaries, { reconcileMissing: true });
  }

  /**
   * Sync the groups from an already-fetched list page (group-list load).
   * Groups absent from a partial page are NOT treated as left.
   */
  async syncFromSummaries(
    summaries: GroupSummary[],
    opts?: { reconcileMissing?: boolean },
  ): Promise<GroupSyncResult[]> {
    const results: GroupSyncResult[] = [];
    const seen = new Set<string>();
    for (const s of summaries) {
      seen.add(s.id);
      results.push(await this.syncGroup(s.id, s));
    }
    if (opts?.reconcileMissing) {
      const me = await this.deps.localUserId();
      for (const g of await this.deps.groupStore.listGroups()) {
        if (seen.has(g.id)) continue;
        const active = await this.deps.groupStore.listMembers(g.id, true);
        if (me && active.some((m) => m.userId === me)) {
          // Locally active but not listed → confirm with the server.
          results.push(await this.syncGroup(g.id));
        }
      }
    }
    return results;
  }

  /** SignalR GroupMembershipChanged (created/added/removed/left). */
  async handleMembershipEvent(payload: { groupId: string; change: string }): Promise<GroupSyncResult> {
    return this.syncGroup(payload.groupId);
  }

  /** Serialized per group. */
  syncGroup(groupId: string, summary?: GroupSummary): Promise<GroupSyncResult> {
    const prev = this.chains.get(groupId) ?? Promise.resolve();
    const run = prev
      .catch(() => undefined)
      .then(() => this.syncGroupInner(groupId, summary));
    this.chains.set(groupId, run);
    void run.finally(() => {
      if (this.chains.get(groupId) === run) this.chains.delete(groupId);
    }).catch(() => undefined);
    return run;
  }

  private async listAllSummaries(): Promise<GroupSummary[]> {
    const out: GroupSummary[] = [];
    let after: string | null = null;
    const maxPages = this.deps.maxPages ?? DEFAULT_MAX_PAGES;
    for (let i = 0; i < maxPages; i++) {
      const page: GroupListPage = await this.deps.groupsApi.listMine({
        limit: this.deps.pageSize ?? DEFAULT_PAGE_SIZE,
        after,
      });
      out.push(...page.items);
      if (!page.nextCursor) break;
      after = page.nextCursor;
    }
    return out;
  }

  private async findSummary(groupId: string): Promise<GroupSummary | null> {
    let after: string | null = null;
    const maxPages = this.deps.maxPages ?? DEFAULT_MAX_PAGES;
    for (let i = 0; i < maxPages; i++) {
      const page: GroupListPage = await this.deps.groupsApi.listMine({
        limit: this.deps.pageSize ?? DEFAULT_PAGE_SIZE,
        after,
      });
      const hit = page.items.find((g) => g.id === groupId);
      if (hit) return hit;
      if (!page.nextCursor) return null;
      after = page.nextCursor;
    }
    return null;
  }

  private async syncGroupInner(
    groupId: string,
    summary?: GroupSummary,
  ): Promise<GroupSyncResult> {
    const result: GroupSyncResult = {
      groupId,
      status: "skipped",
      joined: false,
      added: [],
      removed: [],
      rotated: false,
    };
    const me = await this.deps.localUserId();
    if (!me) return result;

    const now = this.clock();
    const before = await this.deps.groupStore.listMembers(groupId, false);
    const beforeActive = new Set(
      before.filter((m) => m.leftAt == null).map((m) => m.userId),
    );
    const existingGroup = await this.deps.groupStore.getGroup(groupId);

    let serverMembers: GroupMember[];
    try {
      serverMembers = await this.deps.groupsApi.listMembers(groupId);
    } catch (e) {
      if (!isMembershipDenied(e)) throw e;
      // We were removed / left / group gone: stop treating ourselves as a member.
      if (beforeActive.has(me)) {
        await this.deps.groupStore.markMemberLeft(groupId, me, now);
      }
      result.status = "not_member";
      return result;
    }

    const serverById = new Map(serverMembers.map((m) => [m.userId, m]));
    const meRow = serverById.get(me);
    const meActive = !!meRow && meRow.leftAt == null;

    const resolvedSummary =
      summary ?? (existingGroup ? null : await this.findSummary(groupId));
    const firstAdmin = serverMembers
      .filter((m) => m.role === "admin")
      .sort((a, b) => parseTime(a.joinedAt, 0) - parseTime(b.joinedAt, 0))[0];

    const group: LocalGroup = {
      id: groupId,
      encryptedMetadata:
        resolvedSummary?.encryptedMetadataBase64 ?? existingGroup?.encryptedMetadata ?? null,
      createdByUserId:
        existingGroup?.createdByUserId ??
        resolvedSummary?.createdByUserId ??
        firstAdmin?.userId ??
        "",
      createdAt:
        existingGroup?.createdAt ?? parseTime(resolvedSummary?.createdAt, now),
      myRole: meRow?.role ?? existingGroup?.myRole ?? "member",
      lastMessagePreview: existingGroup?.lastMessagePreview ?? "",
      lastMessageAt: Math.max(
        existingGroup?.lastMessageAt ?? 0,
        parseTime(resolvedSummary?.lastActivityAt, 0),
      ),
      unreadCount: existingGroup?.unreadCount ?? 0,
    };
    await this.deps.groupStore.upsertGroup(group);

    for (const m of serverMembers) {
      const row: LocalGroupMember = {
        groupId,
        userId: m.userId,
        username: m.username,
        role: m.role,
        joinedAt: parseTime(m.joinedAt, now),
        leftAt: m.leftAt ? parseTime(m.leftAt, now) : null,
      };
      await this.deps.groupStore.upsertMember(row);
    }
    // Local rows the server no longer knows about → left.
    for (const m of before) {
      if (m.leftAt == null && !serverById.has(m.userId)) {
        await this.deps.groupStore.markMemberLeft(groupId, m.userId, now);
      }
    }

    const afterActive = new Set(
      serverMembers.filter((m) => m.leftAt == null).map((m) => m.userId),
    );
    result.added = [...afterActive].filter((u) => !beforeActive.has(u) && u !== me);
    result.removed = [...beforeActive].filter((u) => !afterActive.has(u) && u !== me);
    result.status = meActive ? "synced" : "not_member";
    if (!meActive) return result;

    if (!beforeActive.has(me)) {
      // Created / invited / re-added / first sync after upgrade on this device.
      result.joined = true;
      await this.deps.senderKeys.distributeOwnKey(groupId);
      await this.deps.senderKeys.requestCatchUp(groupId);
      return result;
    }
    if (result.removed.length > 0) {
      // Rotation redistributes to all current members (incl. newly added).
      await this.deps.senderKeys.rotateOwnSenderKey(groupId);
      result.rotated = true;
      return result;
    }
    for (const u of result.added) {
      await this.deps.senderKeys.shareOwnKeyWithUser(groupId, u);
    }
    return result;
  }
}
