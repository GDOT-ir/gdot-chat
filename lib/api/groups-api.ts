import type { ApiClient } from "@/lib/api/api-client";

export type GroupSummary = {
  id: string;
  encryptedMetadataBase64: string | null;
  createdByUserId: string;
  createdAt: string;
  /** ISO timestamp; drives chats-list sort (most recent send). */
  lastActivityAt: string;
  memberCount: number;
  myRole: string;
  /** Optional remote group home server domain (null/undefined for local). */
  homeServerDomain?: string | null;
  /** Stored last-message preview for the chat list. */
  lastMessagePreview?: string;
  /** Stored unread count for the chat list. */
  unreadCount?: number;
};

export type GroupListPage = {
  items: GroupSummary[];
  nextCursor: string | null;
};

export type GroupMembershipOp = {
  epoch: number;
  bodyBase64: string;
  signatureBase64: string;
  signerUserId: string;
  signerDeviceId: string;
};

export type GroupMember = {
  userId: string;
  username: string;
  role: string;
  joinedAt: string;
  leftAt: string | null;
  /** Optional remote member home server domain (null/undefined for local). */
  serverDomain?: string | null;
};

export type SendGroupMessageResult = {
  groupId: string;
  fanOutCount: number;
  envelopeIds: string[];
};

export const DEFAULT_GROUP_LIST_PAGE_SIZE = 50;
export const DEFAULT_GROUP_OPS_PAGE_SIZE = 200;
export const MAX_GROUP_OPS_PAGE_SIZE = 200;

export type GroupMembershipOpsPage = {
  items: GroupMembershipOp[];
  hasMore: boolean;
  nextAfterEpoch: number | null;
};

export class GroupsApi {
  constructor(private readonly api: ApiClient) {}

  create(body: {
    memberUserIds: string[];
    encryptedMetadataBase64?: string | null;
    signedMembershipBase64?: string | null;
  }): Promise<GroupSummary> {
    return this.api.post<GroupSummary>("/groups", {
      memberUserIds: body.memberUserIds,
      encryptedMetadataBase64: body.encryptedMetadataBase64 ?? null,
      signedMembershipBase64: body.signedMembershipBase64 ?? null,
    });
  }

  listMine(opts?: {
    limit?: number;
    after?: string | null;
  }): Promise<GroupListPage> {
    const q = new URLSearchParams();
    if (opts?.limit != null) q.set("limit", String(opts.limit));
    if (opts?.after) q.set("after", opts.after);
    const qs = q.toString();
    return this.api.get<GroupListPage>(`/groups${qs ? `?${qs}` : ""}`);
  }

  listMembers(groupId: string): Promise<GroupMember[]> {
    return this.api.get<GroupMember[]>(`/groups/${groupId}/members`);
  }

  async listMembershipPage(
    groupId: string,
    opts?: { afterEpoch?: number; limit?: number },
  ): Promise<GroupMembershipOpsPage> {
    const afterEpoch = Math.max(0, Math.trunc(opts?.afterEpoch ?? 0));
    const limit = Math.min(MAX_GROUP_OPS_PAGE_SIZE, Math.max(1, Math.trunc(opts?.limit ?? DEFAULT_GROUP_OPS_PAGE_SIZE)));
    const q = new URLSearchParams({ afterEpoch: String(afterEpoch), limit: String(limit) });
    const path = `/groups/${groupId}/membership?${q.toString()}`;
    if (typeof this.api.getWithResponseHeaders === "function") {
      const { data, headers } = await this.api.getWithResponseHeaders<GroupMembershipOp[]>(path, [
        "X-Has-More",
        "X-Next-After-Epoch",
      ]);
      const items = Array.isArray(data) ? data : [];
      const hasMoreHeader = headers["x-has-more"];
      const nextHeader = headers["x-next-after-epoch"];
      const parsedNext = nextHeader != null && /^\d+$/.test(nextHeader) ? Number(nextHeader) : null;
      const hasMore = hasMoreHeader === "true";
      const nextAfterEpoch =
        hasMore && items.length > 0 ? (parsedNext ?? items[items.length - 1]!.epoch) : null;
      return { items, hasMore, nextAfterEpoch };
    }
    const data = await this.api.get<GroupMembershipOp[]>(path);
    const items = Array.isArray(data) ? data : [];
    return { items, hasMore: false, nextAfterEpoch: null };
  }

  async listMembership(
    groupId: string,
    opts?: { afterEpoch?: number; limit?: number },
  ): Promise<GroupMembershipOp[]> {
    const limit = Math.min(MAX_GROUP_OPS_PAGE_SIZE, Math.max(1, Math.trunc(opts?.limit ?? DEFAULT_GROUP_OPS_PAGE_SIZE)));
    let afterEpoch = Math.max(0, Math.trunc(opts?.afterEpoch ?? 0));
    const all: GroupMembershipOp[] = [];
    const seenEpochs = new Set<number>();
    while (true) {
      const page = await this.listMembershipPage(groupId, { afterEpoch, limit });
      for (const op of page.items) {
        if (!seenEpochs.has(op.epoch)) {
          seenEpochs.add(op.epoch);
          all.push(op);
        }
      }
      if (!page.hasMore || page.items.length === 0) break;
      const nextAfter = page.nextAfterEpoch ?? page.items[page.items.length - 1]!.epoch;
      if (nextAfter <= afterEpoch) break;
      afterEpoch = nextAfter;
    }
    return all.sort((a, b) => a.epoch - b.epoch);
  }

  addMembers(groupId: string, userIds: string[], signedMembershipBase64?: string[]): Promise<void> {
    return this.api.post<void>(`/groups/${groupId}/members`, { userIds, signedMembershipBase64: signedMembershipBase64 ?? null });
  }

  removeMember(groupId: string, userId: string, signedMembershipBase64?: string): Promise<void> {
    return this.api.post<void>(`/groups/${groupId}/members/remove`, {
      userId,
      signedMembershipBase64: signedMembershipBase64 ?? null,
    });
  }

  leave(groupId: string, signedMembershipBase64?: string): Promise<void> {
    return this.api.post<void>(`/groups/${groupId}/leave`, { signedMembershipBase64: signedMembershipBase64 ?? null });
  }

  confirmMembership(groupId: string, signedMembershipBase64: string): Promise<void> {
    return this.api.post<void>(`/groups/${groupId}/membership`, { signedMembershipBase64 });
  }

  send(
    groupId: string,
    body: { messageType: number; ciphertextBase64: string },
  ): Promise<SendGroupMessageResult> {
    return this.api.postPriority<SendGroupMessageResult>(
      `/groups/${groupId}/messages`,
      body,
    );
  }
}
