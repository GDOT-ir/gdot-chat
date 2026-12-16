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
};

export type SendGroupMessageResult = {
  groupId: string;
  fanOutCount: number;
  envelopeIds: string[];
};

export const DEFAULT_GROUP_LIST_PAGE_SIZE = 50;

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

  listMembership(groupId: string): Promise<GroupMembershipOp[]> {
    return this.api.get<GroupMembershipOp[]>(`/groups/${groupId}/membership`);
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
