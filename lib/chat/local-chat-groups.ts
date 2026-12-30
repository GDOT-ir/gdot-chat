import { onGroupInvitesChanged } from "@/lib/chat/group-invite-bus";
import { onGroupStateChanged } from "@/lib/chat/group-state-bus";
import type { GroupSummary } from "@/lib/api/groups-api";
import type { IGroupStore, LocalGroup } from "@/lib/db/group-store";
import { appLockStore } from "@/lib/session/app-lock-store";

/**
 * One shared read of `local_groups` for everything the Chats list derives from it
 * (group titles, pending group invites, local-first group rows). Callers that run in the
 * same tick (focus, invite/title events) share a single SQLCipher query.
 */
type StoreLike = Pick<IGroupStore, "listGroups">;

let cached: { store: StoreLike; promise: Promise<LocalGroup[]> } | null = null;
let wired = false;

export function invalidateLocalGroupsSnapshot(): void {
  cached = null;
}

function wireInvalidation(): void {
  if (wired) return;
  wired = true;
  onGroupStateChanged(() => invalidateLocalGroupsSnapshot());
  onGroupInvitesChanged(() => invalidateLocalGroupsSnapshot());
  appLockStore.onLock(() => invalidateLocalGroupsSnapshot());
}

export function readLocalGroupsShared(store: StoreLike | null | undefined): Promise<LocalGroup[]> {
  if (!store || typeof store.listGroups !== "function") return Promise.resolve([]);
  wireInvalidation();
  if (cached && cached.store === store) return cached.promise;
  // Coalesce reads issued in the same tick (titles + invites on focus); a later refresh
  // always starts its own read so it never reuses an older in-flight snapshot.
  const promise = store.listGroups();
  cached = { store, promise };
  const entry = cached;
  // Only overlap concurrent reads; never serve a settled snapshot later.
  const release = () => {
    if (cached === entry) cached = null;
  };
  promise.then(release, release);
  void Promise.resolve().then(release);
  return promise;
}

export type LocalChatGroups = {
  /** Accepted groups where we are still an active member, mapped to the list summary shape. */
  visible: GroupSummary[];
  /** Titles of every local group (pending invites included, they render in the request area). */
  titles: Record<string, string>;
  pendingIds: Set<string>;
  pending: LocalGroup[];
};

function toIso(ms: number): string {
  return new Date(Number.isFinite(ms) && ms > 0 ? ms : 0).toISOString();
}

export function localGroupToSummary(g: LocalGroup): GroupSummary {
  return {
    id: g.id,
    encryptedMetadataBase64: null,
    createdByUserId: g.createdByUserId,
    createdAt: toIso(g.createdAt),
    lastActivityAt: toIso(Math.max(g.lastMessageAt || 0, g.createdAt || 0)),
    memberCount: 0,
    myRole: g.myRole,
    homeServerDomain: g.homeServerDomain ?? null,
    lastMessagePreview: g.lastMessagePreview ?? "",
    unreadCount: g.unreadCount ?? 0,
  };
}

/**
 * Local-first group rows. A group is a normal row only when its local invite state is
 * "accepted" and we have not left it. Pending invites stay in the request area.
 * `leftGroupIds`: groups where our own member row is marked left.
 */
export function buildLocalChatGroups(
  local: readonly LocalGroup[],
  leftGroupIds: ReadonlySet<string>,
): LocalChatGroups {
  const titles: Record<string, string> = {};
  const pendingIds = new Set<string>();
  const pending: LocalGroup[] = [];
  const visible: GroupSummary[] = [];
  for (const g of local) {
    if (g.title) titles[g.id] = g.title;
    if (g.inviteState === "pending") {
      pendingIds.add(g.id);
      pending.push(g);
      continue;
    }
    if (leftGroupIds.has(g.id)) continue;
    visible.push(localGroupToSummary(g));
  }
  visible.sort(
    (a, b) => Date.parse(b.lastActivityAt || b.createdAt) - Date.parse(a.lastActivityAt || a.createdAt),
  );
  return { visible, titles, pendingIds, pending };
}

export async function loadLocalChatGroups(deps: {
  groupStore: (StoreLike & Partial<Pick<IGroupStore, "listMembers">>) | null | undefined;
  localUserId: () => Promise<string | null>;
}): Promise<LocalChatGroups> {
  const local = await readLocalGroupsShared(deps.groupStore);
  const left = new Set<string>();
  const store = deps.groupStore;
  if (store && typeof store.listMembers === "function" && local.length > 0) {
    const me = await deps.localUserId().catch(() => null);
    if (me) {
      for (const g of local) {
        const members = await store.listMembers(g.id, false).catch(() => null);
        if (!members) continue;
        const mine = members.find((m) => m.userId === me);
        // Left only when our own row exists and is marked left (unknown stays visible until sync).
        if (mine && mine.leftAt != null) left.add(g.id);
      }
    }
  }
  return buildLocalChatGroups(local, left);
}

/** Overlay server activity timestamps onto local rows (sorting parity with the server list). */
export function overlayServerActivity(
  localVisible: readonly GroupSummary[],
  server: readonly GroupSummary[],
): GroupSummary[] {
  if (server.length === 0) return [...localVisible];
  const byId = new Map(server.map((s) => [s.id, s]));
  return localVisible
    .map((g) => {
      const s = byId.get(g.id);
      if (!s) return g;
      const localAt = Date.parse(g.lastActivityAt || g.createdAt) || 0;
      const serverAt = Date.parse(s.lastActivityAt || s.createdAt) || 0;
      return {
        ...g,
        lastActivityAt: serverAt > localAt ? s.lastActivityAt : g.lastActivityAt,
        memberCount: s.memberCount,
        myRole: s.myRole || g.myRole,
        homeServerDomain: s.homeServerDomain ?? g.homeServerDomain ?? null,
      };
    })
    .sort(
      (a, b) => Date.parse(b.lastActivityAt || b.createdAt) - Date.parse(a.lastActivityAt || a.createdAt),
    );
}

export function sameGroupSummaries(a: readonly GroupSummary[], b: readonly GroupSummary[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.id !== y.id ||
      x.lastActivityAt !== y.lastActivityAt ||
      x.createdAt !== y.createdAt ||
      x.myRole !== y.myRole ||
      x.memberCount !== y.memberCount ||
      (x.homeServerDomain ?? null) !== (y.homeServerDomain ?? null) ||
      (x.lastMessagePreview ?? "") !== (y.lastMessagePreview ?? "") ||
      (x.unreadCount ?? 0) !== (y.unreadCount ?? 0) ||
      x.encryptedMetadataBase64 !== y.encryptedMetadataBase64 ||
      x.createdByUserId !== y.createdByUserId
    ) {
      return false;
    }
  }
  return true;
}

export function sameStringRecord(a: Record<string, string>, b: Record<string, string>): boolean {
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  return ka.every((k) => a[k] === b[k]);
}
