/**
 * Group member display name resolution (Option 3 local 1:1 override) +
 * lazy, throttled, cached Key Transparency (KT) verification for federated
 * `member_profile` claims.
 */
import { emitGroupStateChanged } from "@/lib/chat/group-state-bus";
import type { IGroupStore, LocalGroupMember } from "@/lib/db/group-store";
import { normalizeServerDomain } from "@/lib/federation/handle-parser";
import {
  formatGroupMemberFallback,
  isPlaceholderUsername,
  type MemberUsernameSource,
} from "./group-state-payload";

export type GroupMemberDisplaySource =
  | "local_1to1"
  | "kt_verified"
  | "self_e2ee"
  | "kt_failed"
  | "placeholder";

export type ResolvedGroupMemberDisplay = {
  /** Bare username (or `<8hex>` / `<8hex>@<domain>` fallback). */
  label: string;
  source: GroupMemberDisplaySource;
  ktFailed: boolean;
  serverDomain: string | null;
};

/**
 * Display priority (Option 3):
 * 1. Local 1:1 conversation name (`conversations.peerUsername`), if real.
 * 2. E2EE self-attested / KT-verified username (bare name beside @domain pill).
 * 3. On `kt_failed`: `<8hex>@<domain>` fallback with `ktFailed: true` warning.
 * 4. Existing non-placeholder username (legacy same-server groups), else fallback.
 */
export function resolveGroupMemberDisplay(args: {
  userId: string;
  memberUsername?: string | null;
  usernameSource?: MemberUsernameSource | null;
  serverDomain?: string | null;
  local1to1Username?: string | null;
}): ResolvedGroupMemberDisplay {
  const serverDomain = normalizeServerDomain(args.serverDomain ?? null);
  const local1to1 = (args.local1to1Username ?? "").trim();
  if (local1to1 && !isPlaceholderUsername(local1to1, args.userId)) {
    return {
      label: local1to1,
      source: "local_1to1",
      ktFailed: args.usernameSource === "kt_failed",
      serverDomain,
    };
  }
  const src = args.usernameSource ?? "placeholder";
  const rawName = (args.memberUsername ?? "").trim();
  if (src === "kt_failed") {
    return {
      label: formatGroupMemberFallback(args.userId, serverDomain),
      source: "kt_failed",
      ktFailed: true,
      serverDomain,
    };
  }
  if ((src === "kt_verified" || src === "self_e2ee") && !isPlaceholderUsername(rawName, args.userId)) {
    return {
      label: rawName,
      source: src,
      ktFailed: false,
      serverDomain,
    };
  }
  if (rawName && !isPlaceholderUsername(rawName, args.userId)) {
    return {
      label: rawName,
      source: "placeholder",
      ktFailed: false,
      serverDomain,
    };
  }
  return {
    label: formatGroupMemberFallback(args.userId, serverDomain),
    source: "placeholder",
    ktFailed: false,
    serverDomain,
  };
}

export type KtLookupFn = (handle: string) => Promise<{ userId: string } | null>;

type CacheEntry = {
  checkedAt: number;
  outcome: "verified" | "failed";
};

export const KT_VERIFY_OK_TTL_MS = 15 * 60 * 1000;
export const KT_VERIFY_FAIL_TTL_MS = 5 * 60 * 1000;
export const KT_VERIFY_WINDOW_MS = 60 * 1000;
/** Well under server limits (15/min per peer, 30/min per device). */
export const KT_VERIFY_MAX_PER_WINDOW = 10;

export class GroupMemberKtVerifier {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, Promise<MemberUsernameSource | null>>();
  private readonly callTimestamps: number[] = [];
  private readonly clock: () => number;
  private readonly lookup: KtLookupFn;
  private readonly groupStore: Pick<IGroupStore, "setMemberUsernameSource">;
  private readonly onChanged: (groupId: string) => void;

  constructor(deps: {
    lookup: KtLookupFn;
    groupStore: Pick<IGroupStore, "setMemberUsernameSource">;
    clock?: () => number;
    onChanged?: (groupId: string) => void;
  }) {
    this.lookup = deps.lookup;
    this.groupStore = deps.groupStore;
    this.clock = deps.clock ?? (() => Date.now());
    this.onChanged = deps.onChanged ?? emitGroupStateChanged;
  }

  private cacheKey(userId: string, username: string, serverDomain: string): string {
    return `${userId.toLowerCase()}|${username.toLowerCase()}|${serverDomain.toLowerCase()}`;
  }

  private pruneWindow(now: number): void {
    while (this.callTimestamps.length > 0 && now - this.callTimestamps[0]! >= KT_VERIFY_WINDOW_MS) {
      this.callTimestamps.shift();
    }
  }

  private canCallNow(now: number): boolean {
    this.pruneWindow(now);
    return this.callTimestamps.length < KT_VERIFY_MAX_PER_WINDOW;
  }

  /** Lazily verify one federated member's self-attested E2EE username. */
  async verifyMember(
    groupId: string,
    member: Pick<LocalGroupMember, "userId" | "username" | "usernameSource" | "serverDomain">,
  ): Promise<MemberUsernameSource | null> {
    const domain = normalizeServerDomain(member.serverDomain ?? null);
    if (!domain) return null;
    if (member.usernameSource !== "self_e2ee") return null;
    if (isPlaceholderUsername(member.username, member.userId)) return null;

    const key = this.cacheKey(member.userId, member.username, domain);
    const now = this.clock();
    const cached = this.cache.get(key);
    if (cached) {
      const ttl = cached.outcome === "verified" ? KT_VERIFY_OK_TTL_MS : KT_VERIFY_FAIL_TTL_MS;
      if (now - cached.checkedAt < ttl) {
        const next: MemberUsernameSource = cached.outcome === "verified" ? "kt_verified" : "kt_failed";
        await this.groupStore.setMemberUsernameSource?.(groupId, member.userId, next);
        this.onChanged(groupId);
        return next;
      }
    }

    const existingFlight = this.inFlight.get(key);
    if (existingFlight) return existingFlight;

    if (!this.canCallNow(now)) return null;
    this.callTimestamps.push(now);

    const handle = `${member.username.trim().toLowerCase()}@${domain}`;
    const work = (async (): Promise<MemberUsernameSource | null> => {
      try {
        const found = await this.lookup(handle);
        const ts = this.clock();
        if (found && found.userId.toLowerCase() === member.userId.toLowerCase()) {
          this.cache.set(key, { checkedAt: ts, outcome: "verified" });
          await this.groupStore.setMemberUsernameSource?.(groupId, member.userId, "kt_verified");
          this.onChanged(groupId);
          return "kt_verified";
        }
        this.cache.set(key, { checkedAt: ts, outcome: "failed" });
        await this.groupStore.setMemberUsernameSource?.(groupId, member.userId, "kt_failed");
        this.onChanged(groupId);
        return "kt_failed";
      } catch {
        // Transient network / offline error: do NOT falsely mark kt_failed.
        return null;
      } finally {
        this.inFlight.delete(key);
      }
    })();

    this.inFlight.set(key, work);
    return work;
  }

  /** Verify all eligible federated members in a group (throttled sequentially). */
  async verifyMembers(
    groupId: string,
    members: Pick<LocalGroupMember, "userId" | "username" | "usernameSource" | "serverDomain">[],
  ): Promise<void> {
    for (const m of members) {
      if (!m.serverDomain || m.usernameSource !== "self_e2ee") continue;
      await this.verifyMember(groupId, m);
    }
  }
}
