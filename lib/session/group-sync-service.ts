import type {
  GroupListPage,
  GroupMember,
  GroupMembershipOp,
  GroupSummary,
} from "@/lib/api/groups-api";
import {
  emitGroupInvitesChanged,
  resolveGroupAdderUserId,
  type GroupInviteState,
} from "@/lib/chat/group-invite-bus";
import type { IGroupStore, LocalGroup, LocalGroupMember } from "@/lib/db/group-store";
import type { GroupAddPolicy } from "@/stores/settings-store";
import { bytesToBase64 } from "@/lib/crypto/encoding";
import type { FederationClient } from "@/lib/federation/federation-client";
import { normalizeServerDomain } from "@/lib/federation/handle-parser";
import { isPlaceholderUsername, isProtectedUsernameSource } from "@/lib/session/group-state-payload";
import { bytesEqual } from "@/lib/identity/bytes";
import { decodeMembershipBody, membershipHash, type ChainState } from "@/lib/identity/group-membership";
import {
  verifyMembershipChain,
  type MembershipRejectReason,
  type MembershipVerifyResult,
  type SignerKeyLookup,
} from "@/lib/identity/group-membership-verify";
import type { GroupMikGuard } from "@/lib/session/group-mik-guard";
import { appLockStore } from "@/lib/session/app-lock-store";
import { GroupListSyncMarkers, type GroupSyncPageInfo } from "@/lib/session/group-list-sync-markers";
import type { Clock } from "@/lib/session/inbound/constants";
import { systemClock } from "@/lib/session/inbound/constants";

/** Subset of GroupSenderKeyService that membership sync drives. */
export type GroupSyncSenderKeys = {
  distributeOwnKey(groupId: string): Promise<void>;
  rotateOwnSenderKey(groupId: string): Promise<unknown>;
  rotateGroupDeliveryKeyOnRemoval?(groupId: string, removedUserIds: readonly string[], epoch?: number): Promise<unknown>;
  shareOwnKeyWithUser(groupId: string, userId: string): Promise<void>;
  requestCatchUp(groupId: string): Promise<void>;
};

export type GroupSyncDeps = {
  groupsApi: {
    listMine(opts?: { limit?: number; after?: string | null }): Promise<GroupListPage>;
    listMembers(groupId: string): Promise<GroupMember[]>;
    listMembership?(groupId: string, opts?: { afterEpoch?: number; limit?: number }): Promise<GroupMembershipOp[]>;
    leave?(groupId: string): Promise<void>;
  };
  groupStore: IGroupStore;
  senderKeys: GroupSyncSenderKeys;
  localUserId: () => string | null | Promise<string | null>;
  /**
   * Phase 3 round 2: signer-key lookup over verified device lists. With `groupsApi.listMembership`
   * it turns on signed membership: the verified chain, not GET /members, decides who is in.
   * A fresh lookup per sync (it caches device-list refreshes for that run only).
   */
  membershipSignerKey?: () => SignerKeyLookup;
  /** A served chain did not verify (rollback, fork, bad signature…); the last verified state stays. */
  onMembershipRejected?: (
    groupId: string,
    info: { reason: MembershipRejectReason; epoch: number; detail: string },
  ) => Promise<void>;
  /** System lines for members who just became active. */
  onMembersAdded?: (groupId: string, userIds: string[]) => Promise<void>;
  /**
   * Members whose departure was their own signed `leave` statement (a leaver cannot send a group
   * notice after the server removed them, so the remaining members write the line from the chain).
   */
  onMembersLeft?: (groupId: string, departures: { userId: string; epoch: number }[]) => Promise<void>;
  /**
   * Possible withholding by the server: a member reported a newer membership epoch than this phone
   * can fetch, or a different statement at the same epoch; or (first sync) a recent statement was
   * signed by a device its owner has since removed.
   */
  onMembershipWarning?: (
    groupId: string,
    info: { kind: "hidden_changes" | "diverged" | "stale_signer"; epoch: number; userId?: string },
  ) => Promise<void>;
  /** Pinned-vs-current master identity key check for members (round 2b). */
  mikGuard?: Pick<GroupMikGuard, "checkGroup">;
  /** FEAT-29 Option 3: true when the adder is accepted (same notion as 1:1 message requests). */
  isPeerAccepted?: (userId: string) => Promise<boolean>;
  /** FEAT-29 Option 3: "Who can add me to groups" policy (defaults to "everyone"). */
  groupAddPolicy?: () => GroupAddPolicy;
  /** FEAT-29 Option 3: also block the adder when auto-leaving a disallowed group add. */
  autoBlockDisallowedGroupAdder?: () => boolean;
  /** FEAT-29 Option 3: leave hook used when auto-leaving disallowed group adds. */
  leaveGroup?: (groupId: string) => Promise<void>;
  onMemberLeft?: (userId: string) => Promise<void>;
  /** FEAT-29 Option 3: optional block hook when auto-leaving with auto-block enabled. */
  onAutoBlockAdder?: (adderUserId: string) => Promise<void>;
  /** FEAT-29 Option 3: notified whenever invite request state changes. */
  onGroupInviteChanged?: () => void;
  clock?: Clock;
  pageSize?: number;
  /** Hard cap on /groups pages per syncAll (defensive). */
  maxPages?: number;
  /** FEAT-34: optional federation client used to sync remote-home group routes/domains. */
  federationClient?: Pick<FederationClient, "fetchFederatedGroupOps">;
};

export type GroupInvitePolicyDeps = Pick<
  GroupSyncDeps,
  | "isPeerAccepted"
  | "groupAddPolicy"
  | "autoBlockDisallowedGroupAdder"
  | "leaveGroup"
  | "onAutoBlockAdder"
  | "onGroupInviteChanged"
>;

export type GroupSyncResult = {
  groupId: string;
  status: "synced" | "not_member" | "skipped" | "auto_left";
  /** True when this device just became an active member locally. */
  joined: boolean;
  inviteState?: GroupInviteState;
  added: string[];
  removed: string[];
  rotated: boolean;
};

const DEFAULT_PAGE_SIZE = 50;
const DEFAULT_MAX_PAGES = 40;

/** Sync runs whose result is incomplete: never record a list-sync marker for them. */
const incompleteSyncs = new WeakSet<GroupSyncResult>();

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
 * Phase 3 round 2: for a group with a signed membership chain the server's member rows are only
 * a hint. Every statement is verified on this phone (DSK signature against the signer's verified
 * device list, group id, epoch, prev-hash chain, admin rules); the verified chain is stored and
 * decides who is a member. Server-only members are quarantined (no sender key, their messages
 * are shown as unauthorized) on every sync. A shorter (rollback) or different (fork) chain, a bad
 * signature or a load error never falls back to the server list: the last verified state stays.
 *
 * Runs on SyncService.start(), on group-list load and on every SignalR
 * GroupMembershipChanged event (including "created"). Calls for the same group
 * are serialized.
 */
export class GroupSyncService {
  private readonly clock: Clock;
  private readonly chains = new Map<string, Promise<unknown>>();
  private inviteDeps: GroupInvitePolicyDeps = {};

  private federationClient?: Pick<FederationClient, "fetchFederatedGroupOps">;

  /** FEAT-29 Option 3: attach late-wired dependencies (conversationStore, blockedSenderStore). */
  setInvitePolicyDeps(deps: GroupInvitePolicyDeps): void {
    this.inviteDeps = { ...this.inviteDeps, ...deps };
  }

  /** FEAT-34: attach late-wired federation client after wireFederationAndMesh runs. */
  setFederationClient(client: Pick<FederationClient, "fetchFederatedGroupOps"> | undefined): void {
    this.federationClient = client;
  }
  private syncAllInFlight: Promise<GroupSyncResult[]> | null = null;
  /** groupId:epoch heads a peer reported that we already refetched for (no refetch loops). */
  private readonly headRefetched = new Set<string>();
  /** 2A: per-session markers of the summary each group had at its last successful list sync. */
  readonly listSyncMarkers = new GroupListSyncMarkers();

  constructor(private readonly deps: GroupSyncDeps) {
    this.clock = deps.clock ?? systemClock;
    appLockStore.onLock(() => this.listSyncMarkers.clear());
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
    opts?: { reconcileMissing?: boolean; skipUnchanged?: boolean; page?: GroupSyncPageInfo },
  ): Promise<GroupSyncResult[]> {
    const results: GroupSyncResult[] = [];
    const seen = new Set<string>();
    // 2A: a Chats-list refresh skips groups whose server summary is unchanged since their last
    // successful sync, unless a full reconciliation is due (first run, reconnect, interval).
    const markers = this.listSyncMarkers;
    const selective = opts?.skipUnchanged === true && !opts?.reconcileMissing;
    const now = this.clock();
    const listRun = selective ? markers.beginListSync(now, opts?.page) : null;
    const fullDue = listRun ? listRun.fullDue : true;
    let allOk = true;
    for (const s of summaries) {
      seen.add(s.id);
      if (selective && !markers.needsSync(s, fullDue, opts?.page !== undefined)) continue;
      try {
        const revision = markers.revision(s.id);
        const r = await this.syncGroup(s.id, s);
        results.push(r);
        if (r.status === "skipped" || incompleteSyncs.has(r)) {
          allOk = false;
          markers.invalidateGroup(s.id);
        } else if (markers.revision(s.id) !== revision) {
          // Invalidated while this run was in flight (membership event, lock, failed sync): retry later.
          allOk = false;
          markers.invalidateGroup(s.id);
        } else markers.recordSynced(s);
      } catch (e) {
        allOk = false;
        markers.invalidateGroup(s.id);
        if (!selective) throw e;
      }
    }
    if (listRun) markers.finishListSync(listRun, allOk);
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
    // Membership may have changed: the next list refresh must re-verify this group.
    this.listSyncMarkers.invalidateGroup(payload.groupId);
    try {
      return await this.syncGroup(payload.groupId);
    } catch (e) {
      this.listSyncMarkers.invalidateGroup(payload.groupId);
      throw e;
    }
  }

  /** Serialized per group. */
  syncGroup(groupId: string, summary?: GroupSummary): Promise<GroupSyncResult> {
    const prev = this.chains.get(groupId) ?? Promise.resolve();
    const run = prev
      .catch(() => undefined)
      .then(async () => {
        try {
          const r = await this.syncGroupInner(groupId, summary);
          if (r.status === "skipped" || incompleteSyncs.has(r)) this.listSyncMarkers.invalidateGroup(groupId);
          return r;
        } catch (e) {
          this.listSyncMarkers.invalidateGroup(groupId);
          throw e;
        }
      });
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

  /** Verified chain for the group, "unavailable" to keep the last local state, "denied" when not a member. */
  private async loadVerifiedChain(groupId: string, onRejected?: () => void): Promise<ChainState | "unavailable" | "denied"> {
    const stored = [...((await this.deps.groupStore.listMembershipOps?.(groupId)) ?? [])].sort(
      (a, b) => a.epoch - b.epoch,
    );
    const storedContiguous = stored.every((op, idx) => op.epoch === idx + 1);
    const storedMaxEpoch = storedContiguous && stored.length > 0 ? stored[stored.length - 1]!.epoch : 0;

    let served: GroupMembershipOp[];
    try {
      served = await this.deps.groupsApi.listMembership!(groupId, { afterEpoch: storedMaxEpoch });
    } catch (e) {
      return isMembershipDenied(e) ? "denied" : "unavailable";
    }

    // Incremental fetch returns only ops with epoch > storedMaxEpoch (or [] when up to date).
    // Prepend already-verified stored ops so verifyMembershipChain checks the full contiguous chain
    // while only checking signatures on newly fetched ops. If a legacy server or rollback returns
    // ops starting at or below storedMaxEpoch, pass them through directly so rollback/fork checks fire.
    const isIncremental =
      storedMaxEpoch > 0 && (served.length === 0 || served.every((o) => o.epoch > storedMaxEpoch));
    const combined: GroupMembershipOp[] = isIncremental
      ? [
          ...stored.map((s) => ({
            epoch: s.epoch,
            bodyBase64: bytesToBase64(s.body),
            signatureBase64: bytesToBase64(s.signature),
            signerUserId: s.signerUserId,
            signerDeviceId: s.signerDeviceId,
          })),
          ...served,
        ]
      : served;

    let v: MembershipVerifyResult;
    try {
      v = await verifyMembershipChain({
        groupId,
        stored,
        served: combined,
        signerKey: this.deps.membershipSignerKey!(),
      });
    } catch {
      return "unavailable";
    }
    if (!v.ok) {
      onRejected?.();
      await this.deps.onMembershipRejected?.(groupId, { reason: v.reason, epoch: v.epoch, detail: v.detail })?.catch(() => undefined);
      return v.state.epoch === 0 ? "unavailable" : v.state;
    }
    if (v.appended.length > 0) await this.deps.groupStore.appendMembershipOps?.(groupId, v.appended);
    for (const s of v.staleSigners) {
      await this.deps
        .onMembershipWarning?.(groupId, { kind: "stale_signer", epoch: s.epoch, userId: s.userId })
        ?.catch(() => undefined);
    }
    return v.state;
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
    const prevById = new Map(before.map((m) => [m.userId, m]));
    // Quarantined rows never count as members (they get no key and their messages are blocked).
    const beforeActive = new Set(
      before.filter((m) => m.leftAt == null && m.authState !== "quarantine").map((m) => m.userId),
    );
    const existingGroup = await this.deps.groupStore.getGroup(groupId);

    const incomplete = () => {
      incompleteSyncs.add(result);
    };
    const markSelfLeft = async () => {
      incomplete();
      if (beforeActive.has(me)) {
        await this.deps.groupStore.markMemberLeft(groupId, me, now);
        if (this.deps.onMemberLeft) {
          for (const other of beforeActive) {
            if (other !== me) void this.deps.onMemberLeft(other).catch(() => undefined);
          }
        }
      }
      result.status = "not_member";
      return result;
    };

    let serverMembers: GroupMember[];
    try {
      serverMembers = await this.deps.groupsApi.listMembers(groupId);
    } catch (e) {
      if (!isMembershipDenied(e)) throw e;
      // We were removed / left / group gone: stop treating ourselves as a member.
      return markSelfLeft();
    }

    const signed = !!(this.deps.groupsApi.listMembership && this.deps.membershipSignerKey);
    let chain: ChainState | null = null;
    if (signed) {
      const loaded = await this.loadVerifiedChain(groupId, incomplete);
      if (loaded === "denied") return markSelfLeft();
      if (loaded === "unavailable") {
        // Never fall back to the server's list: keep what this phone last verified.
        incomplete();
        result.status = beforeActive.has(me) ? "synced" : "not_member";
        return result;
      }
      chain = loaded.epoch > 0 ? loaded : null;
    }

    const resolvedSummaryEarly = summary ?? (existingGroup ? null : await this.findSummary(groupId));
    let resolvedHomeDomain = normalizeServerDomain(
      resolvedSummaryEarly?.homeServerDomain !== undefined
        ? resolvedSummaryEarly.homeServerDomain
        : (existingGroup?.homeServerDomain ?? null),
    );
    const fedDomainByUser = new Map<string, string>();
    const fedClient = this.federationClient ?? this.deps.federationClient;
    if (resolvedHomeDomain && fedClient?.fetchFederatedGroupOps) {
      try {
        const fedOps = await fedClient.fetchFederatedGroupOps(groupId);
        resolvedHomeDomain = normalizeServerDomain(fedOps?.homeServerDomain) ?? resolvedHomeDomain;
        for (const fm of fedOps?.members ?? []) {
          if (fm.userId === me) continue;
          const dom = normalizeServerDomain(fm.serverDomain);
          if (dom) fedDomainByUser.set(fm.userId, dom);
        }
      } catch {
        // Offline or transient S2S failure: keep server DTO / previously cached domains.
        incomplete();
      }
    }
    const resolveMemberDomain = (
      userId: string,
      srv: GroupMember | undefined,
      prev: LocalGroupMember | undefined,
    ): string | null => {
      if (srv && srv.serverDomain !== undefined) {
        return normalizeServerDomain(srv.serverDomain);
      }
      if (userId === me) return null;
      return fedDomainByUser.get(userId) ?? normalizeServerDomain(prev?.serverDomain ?? null);
    };

    const joinedNow = !beforeActive.has(me);
    const rows: LocalGroupMember[] = [];
    const serverById = new Map(serverMembers.map((m) => [m.userId, m]));
    const quarantineRow = (m: GroupMember): LocalGroupMember => ({
      groupId,
      userId: m.userId,
      username: prevById.get(m.userId) && isProtectedUsernameSource(prevById.get(m.userId)!.usernameSource) ? prevById.get(m.userId)!.username : m.username,
      role: m.role,
      joinedAt: parseTime(m.joinedAt, now),
      leftAt: null,
      authState: "quarantine",
      reviewState: prevById.get(m.userId)?.reviewState === "reviewed" ? "reviewed" : "pending",
      serverDomain: resolveMemberDomain(m.userId, m, prevById.get(m.userId)),
    });
    let myRole: string | null = null;

    if (chain) {
      for (const cm of chain.members) {
        const prev = prevById.get(cm.userId);
        const srv = serverById.get(cm.userId);
        const keepPrevProfile = prev && isProtectedUsernameSource(prev.usernameSource);
        const srvName = srv?.username?.trim() || "";
        const username = keepPrevProfile
          ? prev.username
          : srvName && !isPlaceholderUsername(srvName, cm.userId)
            ? srvName
            : prev?.username && !isPlaceholderUsername(prev.username, cm.userId)
              ? prev.username
              : srvName || prev?.username || cm.userId.slice(0, 8);
        if (cm.userId === me && cm.active) myRole = cm.role;
        if (cm.active) {
          const wasActive = beforeActive.has(cm.userId);
          rows.push({
            groupId,
            userId: cm.userId,
            username,
            role: cm.role,
            joinedAt: wasActive && prev ? prev.joinedAt : parseTime(srv?.joinedAt, now),
            leftAt: null,
            authState: "member",
            reviewState: wasActive
              ? (prev?.reviewState ?? "legacy")
              : joinedNow || cm.userId === me
                ? "legacy"
                : "pending",
            joinedEpoch: cm.joinedEpoch,
            leftEpoch: null,
            pinnedMik: cm.mik,
            serverDomain: resolveMemberDomain(cm.userId, srv, prev),
            ...(keepPrevProfile
              ? { usernameSource: prev.usernameSource, usernameUpdatedAt: prev.usernameUpdatedAt ?? null }
              : {}),
          });
        } else {
          const serverSaysActive = !!srv && srv.leftAt == null && cm.userId !== me;
          rows.push({
            groupId,
            userId: cm.userId,
            username,
            role: cm.role,
            joinedAt: prev?.joinedAt ?? parseTime(srv?.joinedAt, now),
            leftAt: serverSaysActive ? null : (prev?.leftAt ?? (srv?.leftAt ? parseTime(srv.leftAt, now) : now)),
            authState: serverSaysActive ? "quarantine" : "member",
            reviewState: prev?.reviewState ?? "legacy",
            joinedEpoch: cm.joinedEpoch,
            leftEpoch: cm.leftEpoch,
            pinnedMik: cm.mik,
            serverDomain: resolveMemberDomain(cm.userId, srv, prev),
            ...(keepPrevProfile
              ? { usernameSource: prev.usernameSource, usernameUpdatedAt: prev.usernameUpdatedAt ?? null }
              : {}),
          });
        }
      }
      const inChain = new Set(chain.members.map((m) => m.userId));
      for (const s of serverMembers) {
        if (s.leftAt == null && !inChain.has(s.userId) && s.userId !== me) rows.push(quarantineRow(s));
      }
    } else {
      // No signed chain yet (legacy group, or wiring without membership signing).
      const guard = signed && beforeActive.size > 0;
      for (const s of serverMembers) {
        const prev = prevById.get(s.userId);
        if (guard && s.leftAt == null && !beforeActive.has(s.userId)) {
          // Not in the set this phone already had and not signed by anyone: quarantine.
          if (s.userId !== me) rows.push(quarantineRow(s));
          continue;
        }
        if (s.userId === me && s.leftAt == null) myRole = s.role;
        const keepPrevProfile = prev && isProtectedUsernameSource(prev.usernameSource);
        const srvName = s.username?.trim() || "";
        const keptUsername = keepPrevProfile
          ? prev.username
          : srvName && !isPlaceholderUsername(srvName, s.userId)
            ? srvName
            : prev?.username && !isPlaceholderUsername(prev.username, s.userId)
              ? prev.username
              : s.username;
        rows.push({
          groupId,
          userId: s.userId,
          username: keptUsername,
          role: s.role,
          joinedAt: parseTime(s.joinedAt, now),
          leftAt: s.leftAt ? parseTime(s.leftAt, now) : null,
          authState: prev?.authState === "member" ? "member" : "legacy",
          reviewState: prev?.reviewState ?? "legacy",
          serverDomain: resolveMemberDomain(s.userId, s, prev),
          ...(keepPrevProfile
            ? { usernameSource: prev.usernameSource, usernameUpdatedAt: prev.usernameUpdatedAt ?? null }
            : {}),
        });
      }
    }

    const meActive = myRole !== null;
    const resolvedSummary = resolvedSummaryEarly;
    const admins = rows
      .filter((m) => m.role === "admin" && m.authState !== "quarantine")
      .sort((a, b) => a.joinedAt - b.joinedAt);
    // FEAT-29 Option 3: evaluate invite request / auto-leave policy only on newly discovered groups.
    const isPeerAcceptedFn = this.inviteDeps.isPeerAccepted ?? this.deps.isPeerAccepted;
    const policyFn = this.inviteDeps.groupAddPolicy ?? this.deps.groupAddPolicy;
    const autoBlockFn = this.inviteDeps.autoBlockDisallowedGroupAdder ?? this.deps.autoBlockDisallowedGroupAdder;
    const leaveGroupFn = this.inviteDeps.leaveGroup ?? this.deps.leaveGroup ?? this.deps.groupsApi.leave?.bind(this.deps.groupsApi);
    const onAutoBlockFn = this.inviteDeps.onAutoBlockAdder ?? this.deps.onAutoBlockAdder;
    const onInviteChangedFn = this.inviteDeps.onGroupInviteChanged ?? this.deps.onGroupInviteChanged;

    let nextInviteState: GroupInviteState = existingGroup?.inviteState ?? "accepted";
    let nextInvitedByUserId: string | null = existingGroup?.invitedByUserId ?? null;
    const isBrandNewJoin = meActive && joinedNow && !existingGroup;

    if (isBrandNewJoin) {
      const storedOps = chain ? ((await this.deps.groupStore.listMembershipOps?.(groupId)) ?? []) : [];
      const adderUserId = resolveGroupAdderUserId({
        ops: storedOps,
        me,
        fallbackCreatorUserId: resolvedSummary?.createdByUserId ?? admins[0]?.userId ?? "",
      });
      const selfAdded = Boolean(adderUserId) && adderUserId.toLowerCase() === me.toLowerCase();
      if (!selfAdded && isPeerAcceptedFn) {
        const isAccepted = adderUserId
          ? await isPeerAcceptedFn(adderUserId).catch(() => {
              incomplete();
              return false;
            })
          : false;
        const policy: GroupAddPolicy = policyFn ? policyFn() : "everyone";
        const autoBlock = autoBlockFn ? autoBlockFn() : false;
        const shouldAutoLeave = policy === "nobody" || (policy === "contacts" && !isAccepted);
        if (shouldAutoLeave && leaveGroupFn) {
          let leftServer = false;
          try {
            await leaveGroupFn(groupId);
            leftServer = true;
          } catch {
            leftServer = false;
            incomplete();
          }
          if (leftServer) {
            if (autoBlock && adderUserId && onAutoBlockFn) {
              await onAutoBlockFn(adderUserId).catch(incomplete);
            }
            result.status = "auto_left";
            emitGroupInvitesChanged();
            onInviteChangedFn?.();
            return result;
          }
          // Leave failed (e.g. offline): hold as pending so the user is still protected.
          nextInviteState = "pending";
          nextInvitedByUserId = adderUserId || null;
        } else if (shouldAutoLeave) {
          nextInviteState = "pending";
          nextInvitedByUserId = adderUserId || null;
        } else if (!isAccepted) {
          nextInviteState = "pending";
          nextInvitedByUserId = adderUserId || null;
        }
      }
    }

    const group: LocalGroup = {
      id: groupId,
      encryptedMetadata: null,
      title: existingGroup?.title ?? null,
      titleUpdatedAt: existingGroup?.titleUpdatedAt ?? null,
      titleActorUserId: existingGroup?.titleActorUserId ?? null,
      createdByUserId:
        existingGroup?.createdByUserId ?? resolvedSummary?.createdByUserId ?? admins[0]?.userId ?? "",
      createdAt: existingGroup?.createdAt ?? parseTime(resolvedSummary?.createdAt, now),
      myRole: myRole ?? existingGroup?.myRole ?? "member",
      lastMessagePreview: existingGroup?.lastMessagePreview ?? "",
      lastMessageAt: Math.max(existingGroup?.lastMessageAt ?? 0, parseTime(resolvedSummary?.lastActivityAt, 0)),
      unreadCount: existingGroup?.unreadCount ?? 0,
      membershipEpoch: chain?.epoch ?? 0,
      membershipConfirmed: !!chain,
      homeServerDomain: resolvedHomeDomain,
      inviteState: nextInviteState,
      invitedByUserId: nextInvitedByUserId,
    };
    await this.deps.groupStore.upsertGroup(group);
    if (isBrandNewJoin && nextInviteState === "pending") {
      emitGroupInvitesChanged();
      onInviteChangedFn?.();
    }

    for (const row of rows) await this.deps.groupStore.upsertMember(row);
    const written = new Set(rows.map((r) => r.userId));
    // Local rows nobody lists any more (or ourselves when the chain left us out) → left.
    for (const m of before) {
      if (m.leftAt == null && (!written.has(m.userId) || (m.userId === me && !meActive))) {
        await this.deps.groupStore.markMemberLeft(groupId, m.userId, now);
        if (m.userId !== me && this.deps.onMemberLeft) {
          void this.deps.onMemberLeft(m.userId).catch(() => undefined);
        }
      }
    }

    const afterActive = new Set(
      rows.filter((m) => m.leftAt == null && m.authState !== "quarantine").map((m) => m.userId),
    );
    result.added = [...afterActive].filter((u) => !beforeActive.has(u) && u !== me);
    result.removed = [...beforeActive].filter((u) => !afterActive.has(u) && u !== me);
    result.status = meActive ? "synced" : "not_member";
    if (!meActive) return result;
    if (!joinedNow && result.added.length > 0) {
      await this.deps.onMembersAdded?.(groupId, result.added);
    }
    if (!joinedNow && chain && result.removed.length > 0 && this.deps.onMembersLeft) {
      const ops = (await this.deps.groupStore.listMembershipOps?.(groupId)) ?? [];
      const departures: { userId: string; epoch: number }[] = [];
      for (const u of result.removed) {
        const epoch = chain.members.find((m) => m.userId === u)?.leftEpoch;
        const op = epoch ? ops.find((o) => o.epoch === epoch) : undefined;
        if (op && decodeMembershipBody(op.body).op === "leave") departures.push({ userId: u, epoch: epoch! });
      }
      if (departures.length > 0) await this.deps.onMembersLeft(groupId, departures).catch(incomplete);
    }
    // Round 2b: a member whose current identity key is not the one the chain pinned gets no key.
    const newlyMismatched = (await this.deps.mikGuard?.checkGroup(groupId).catch(() => {
      incomplete();
      return [] as string[];
    })) ?? [];

    result.inviteState = nextInviteState;
    if (nextInviteState === "pending") {
      // FEAT-29: keep group in Requests without leaking our sender key or pinging strangers.
      return result;
    }

    if (joinedNow) {
      // Created / invited / re-added / first sync after upgrade on this device.
      result.joined = true;
      await this.deps.senderKeys.distributeOwnKey(groupId);
      await this.deps.senderKeys.requestCatchUp(groupId);
      return result;
    }
    if (result.removed.length > 0 || newlyMismatched.length > 0) {
      // Rotation redistributes to all current members (incl. newly added, minus withheld ones).
      await this.deps.senderKeys.rotateOwnSenderKey(groupId);
      result.rotated = true;
      if (result.removed.length > 0) {
        await this.deps.senderKeys.rotateGroupDeliveryKeyOnRemoval?.(
          groupId,
          result.removed,
          group.membershipEpoch ?? undefined,
        );
      }
      return result;
    }
    for (const u of result.added) {
      await this.deps.senderKeys.shareOwnKeyWithUser(groupId, u);
    }
    return result;
  }

  /**
   * Round 2b: a member's group message said which membership head (epoch + hash of the newest
   * statement) THEY verified. A newer epoch → refetch; if the server still does not deliver it, or
   * the statement at the same epoch differs from ours, warn once (the server may be hiding changes).
   */
  async handlePeerMembershipHead(
    groupId: string,
    fromUserId: string,
    head: { epoch: number; hash: Uint8Array },
  ): Promise<"ok" | "refetched" | "hidden_changes" | "diverged" | "ignored"> {
    if (!this.deps.groupsApi.listMembership || head.epoch < 1) return "ignored";
    const local = (await this.deps.groupStore.getGroup(groupId))?.membershipEpoch ?? 0;
    if (head.epoch > local) {
      const key = `${groupId}:${head.epoch}`;
      if (this.headRefetched.has(key)) return "ignored";
      this.headRefetched.add(key);
      await this.syncGroup(groupId).catch(() => undefined);
      const after = (await this.deps.groupStore.getGroup(groupId))?.membershipEpoch ?? 0;
      if (after < head.epoch) {
        await this.deps
          .onMembershipWarning?.(groupId, { kind: "hidden_changes", epoch: head.epoch, userId: fromUserId })
          ?.catch(() => undefined);
        return "hidden_changes";
      }
    }
    const ops = (await this.deps.groupStore.listMembershipOps?.(groupId)) ?? [];
    const mine = ops.find((o) => o.epoch === head.epoch);
    if (!mine) return head.epoch > local ? "refetched" : "ignored";
    if (!bytesEqual(membershipHash(mine.body), head.hash)) {
      await this.deps
        .onMembershipWarning?.(groupId, { kind: "diverged", epoch: head.epoch, userId: fromUserId })
        ?.catch(() => undefined);
      return "diverged";
    }
    return head.epoch > local ? "refetched" : "ok";
  }
}
