import type { StoredMembershipOp } from "@/lib/identity/group-membership";

import type { ExpiringTextCodec } from "@/lib/session/disappearing/ephemeral-bucket-cipher";
import type { MemberUsernameSource } from "@/lib/session/group-state-payload";

import type { IDatabase } from "./database-types";

export type MemberAuthState = "legacy" | "member" | "quarantine";
export type MemberReviewState = "legacy" | "pending" | "reviewed";
export type GroupInviteState = "accepted" | "pending";

export type LocalGroup = {
  id: string;
  encryptedMetadata: string | null;
  createdByUserId: string;
  createdAt: number;
  myRole: string;
  lastMessagePreview: string;
  lastMessageAt: number;
  unreadCount: number;
  /** Highest signed epoch verified on this phone. 0 until a chain exists. */
  membershipEpoch?: number;
  /** True once a verified signed genesis is stored. */
  membershipConfirmed?: boolean;
  /** Round 9: remote group home server domain (null/undefined for local home server). */
  homeServerDomain?: string | null;
  /** FEAT-29: whether this group is accepted into the chat list or held in Requests. */
  inviteState?: GroupInviteState;
  /** FEAT-29: user ID who added us to this group (when known). */
  invitedByUserId?: string | null;
  /** SEC-71: E2EE group title received via admin-signed group_metadata. */
  title?: string | null;
  titleUpdatedAt?: number | null;
  titleActorUserId?: string | null;
};

export type LocalGroupMember = {
  groupId: string;
  userId: string;
  username: string;
  role: string;
  joinedAt: number;
  leftAt: number | null;
  joinedEpoch?: number | null;
  leftEpoch?: number | null;
  /** Master identity key the admitting statement pinned. */
  pinnedMik?: Uint8Array | null;
  reviewState?: MemberReviewState;
  /** quarantine: the server listed this user with no verified member signature. */
  authState?: MemberAuthState;
  /**
   * The member's current verified master identity key differs from pinnedMik (and from any key
   * the user accepted for them): no sender key until the user accepts the new safety number.
   */
  mikMismatch?: boolean;
  /** Master identity key the user explicitly accepted for this member (safety-number screen). */
  acceptedMik?: Uint8Array | null;
  /** Round 9 / FEAT-34: remote member home server domain (null/undefined for local home server). */
  serverDomain?: string | null;
  /** E2EE member_profile provenance. */
  usernameSource?: MemberUsernameSource;
  usernameUpdatedAt?: number | null;
};

export interface IGroupStore {
  upsertGroup(group: LocalGroup): Promise<void>;
  getGroup(id: string): Promise<LocalGroup | null>;
  listGroups(): Promise<LocalGroup[]>;
  /** Fields left undefined keep their stored value (auth / review state, epochs, pinned key). */
  upsertMember(member: LocalGroupMember): Promise<void>;
  /** activeOnly: not left and not quarantined. */
  listMembers(groupId: string, activeOnly?: boolean): Promise<LocalGroupMember[]>;
  markMemberLeft(groupId: string, userId: string, leftAt: number): Promise<void>;
  setMemberAuth?(groupId: string, userId: string, authState: MemberAuthState, reviewState?: MemberReviewState): Promise<void>;
  /** Identity-key check result; `acceptedMik` undefined keeps the stored accepted key. */
  setMemberMik?(groupId: string, userId: string, v: { mismatch: boolean; acceptedMik?: Uint8Array | null }): Promise<void>;
  /** Group ids where `userId` is an active (not left, not quarantined) local member. */
  listActiveGroupIdsForMember(userId: string): Promise<string[]>;
  touchPreview(groupId: string, preview: string, at: number): Promise<void>;
  /** FEAT-29: update invite request state for a group. */
  setGroupInviteState?(groupId: string, state: GroupInviteState, invitedByUserId?: string | null): Promise<void>;
  /** Round 1b (history import rollback): remove a group row the import created, with its members. */
  deleteGroup?(id: string): Promise<void>;
  /** Phase 3 round 2: the membership statements this phone verified, oldest first. */
  listMembershipOps?(groupId: string): Promise<StoredMembershipOp[]>;
  /** Append statements that just verified (epochs continue the stored chain). */
  appendMembershipOps?(groupId: string, ops: StoredMembershipOp[]): Promise<void>;
  /** Round 3 (undo of a restore): forget the stored statements of a group. */
  deleteMembershipOps?(groupId: string): Promise<void>;
  /** Round 3 / 1b (undo of an import): remove one member row it created. */
  deleteMember?(groupId: string, userId: string): Promise<void>;
  /** SEC-71: store an E2EE group title verified from an active admin. */
  setGroupTitle?(groupId: string, title: string | null, updatedAt: number | null, actorUserId: string | null): Promise<void>;
  /** E2EE member_profile: store self-attested/KT username + provenance. */
  setMemberUsername?(groupId: string, userId: string, username: string, source: MemberUsernameSource, updatedAt: number | null, serverDomain?: string | null): Promise<void>;
  /** KT check: update only username provenance without altering username text. */
  setMemberUsernameSource?(groupId: string, userId: string, source: MemberUsernameSource): Promise<void>;
}

type GroupRow = {
  id: string;
  encrypted_metadata: string | null;
  created_by_user_id: string;
  created_at: number;
  my_role: string;
  last_message_preview: string;
  last_message_at: number;
  unread_count: number;
  gm_epoch: number | null;
  gm_confirmed: number | null;
  home_server_domain?: string | null;
  invite_state?: string | null;
  invited_by_user_id?: string | null;
  title?: string | null;
  title_updated_at?: number | null;
  title_actor_user_id?: string | null;
};

type MemberRow = {
  group_id: string;
  user_id: string;
  username: string;
  role: string;
  joined_at: number;
  left_at: number | null;
  auth_state: string | null;
  review_state: string | null;
  joined_epoch: number | null;
  left_epoch: number | null;
  pinned_mik: Uint8Array | null;
  mik_mismatch: number | null;
  accepted_mik: Uint8Array | null;
  server_domain?: string | null;
  username_source?: string | null;
  username_updated_at?: number | null;
};

function mapGroup(r: GroupRow): LocalGroup {
  return {
    id: r.id,
    encryptedMetadata: r.encrypted_metadata,
    createdByUserId: r.created_by_user_id,
    createdAt: r.created_at,
    myRole: r.my_role,
    lastMessagePreview: r.last_message_preview,
    lastMessageAt: r.last_message_at,
    unreadCount: r.unread_count,
    membershipEpoch: r.gm_epoch ?? 0,
    membershipConfirmed: (r.gm_confirmed ?? 0) === 1,
    homeServerDomain: r.home_server_domain ?? null,
    inviteState: r.invite_state === "pending" ? "pending" : "accepted",
    invitedByUserId: r.invited_by_user_id ?? null,
    title: r.title ?? null,
    titleUpdatedAt: r.title_updated_at ?? null,
    titleActorUserId: r.title_actor_user_id ?? null,
  };
}

function mapMember(r: MemberRow): LocalGroupMember {
  return {
    groupId: r.group_id,
    userId: r.user_id,
    username: r.username,
    role: r.role,
    joinedAt: r.joined_at,
    leftAt: r.left_at,
    joinedEpoch: r.joined_epoch ?? null,
    leftEpoch: r.left_epoch ?? null,
    pinnedMik: r.pinned_mik ? new Uint8Array(r.pinned_mik) : null,
    reviewState: (r.review_state as MemberReviewState | null) ?? "legacy",
    authState: (r.auth_state as MemberAuthState | null) ?? "legacy",
    mikMismatch: (r.mik_mismatch ?? 0) === 1,
    acceptedMik: r.accepted_mik ? new Uint8Array(r.accepted_mik) : null,
    serverDomain: r.server_domain ?? null,
    usernameSource: (r.username_source as MemberUsernameSource | null) ?? "placeholder",
    usernameUpdatedAt: r.username_updated_at ?? null,
  };
}

const GROUP_SELECT = `SELECT g.id, g.encrypted_metadata, g.created_by_user_id, g.created_at, g.my_role, g.last_message_preview, g.last_message_at, g.unread_count, g.home_server_domain, g.invite_state, g.invited_by_user_id, g.title, g.title_updated_at, g.title_actor_user_id, s.epoch AS gm_epoch, s.confirmed AS gm_confirmed
  FROM local_groups g LEFT JOIN group_membership_state s ON s.group_id = g.id`;
const MEMBER_SELECT = `SELECT m.group_id, m.user_id, m.username, m.role, m.joined_at, m.left_at, m.server_domain, m.username_source, m.username_updated_at, a.auth_state, a.review_state, a.joined_epoch, a.left_epoch, a.pinned_mik,
    k.mismatch AS mik_mismatch, k.accepted_mik
  FROM local_group_members m
  LEFT JOIN group_member_auth a ON a.group_id = m.group_id AND a.user_id = m.user_id
  LEFT JOIN group_member_mik k ON k.group_id = m.group_id AND k.user_id = m.user_id`;
const NOT_QUARANTINED = `COALESCE(a.auth_state, 'legacy') <> 'quarantine'`;

export class GroupStore implements IGroupStore {
  private expiringCodec: ExpiringTextCodec | null;

  constructor(private readonly db: IDatabase, expiringCodec?: ExpiringTextCodec | null) {
    this.expiringCodec = expiringCodec ?? null;
  }

  /** Attach or update the time-bucket unsealer for disappearing previews (P2-02). */
  setExpiringCodec(codec: ExpiringTextCodec | null): void {
    this.expiringCodec = codec;
  }

  private unsealGroup(row: GroupRow): LocalGroup {
    const g = mapGroup(row);
    if (this.expiringCodec && g.lastMessagePreview) {
      g.lastMessagePreview = this.expiringCodec.unsealPreview(g.id, g.lastMessagePreview);
    }
    return g;
  }

  async upsertGroup(group: LocalGroup): Promise<void> {
    await this.db.run(
      `INSERT INTO local_groups (
         id, encrypted_metadata, created_by_user_id, created_at, my_role,
         last_message_preview, last_message_at, unread_count
       ) VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET
         encrypted_metadata=excluded.encrypted_metadata,
         my_role=excluded.my_role,
         last_message_preview=excluded.last_message_preview,
         last_message_at=excluded.last_message_at,
         unread_count=excluded.unread_count`,
      [
        group.id,
        group.encryptedMetadata,
        group.createdByUserId,
        group.createdAt,
        group.myRole,
        group.lastMessagePreview,
        group.lastMessageAt,
        group.unreadCount,
      ],
    );
    if (group.homeServerDomain !== undefined) {
      await this.db.run(
        `UPDATE local_groups SET home_server_domain = ? WHERE id = ?`,
        [group.homeServerDomain ?? null, group.id],
      );
    }
    if (group.title !== undefined || group.titleUpdatedAt !== undefined || group.titleActorUserId !== undefined) {
      await this.db.run(
        `UPDATE local_groups SET
           title = CASE WHEN ? = 1 THEN ? ELSE title END,
           title_updated_at = CASE WHEN ? = 1 THEN ? ELSE title_updated_at END,
           title_actor_user_id = CASE WHEN ? = 1 THEN ? ELSE title_actor_user_id END
         WHERE id = ?`,
        [
          group.title !== undefined ? 1 : 0, group.title ?? null,
          group.titleUpdatedAt !== undefined ? 1 : 0, group.titleUpdatedAt ?? null,
          group.titleActorUserId !== undefined ? 1 : 0, group.titleActorUserId ?? null,
          group.id,
        ],
      );
    }
    if (group.inviteState !== undefined || group.invitedByUserId !== undefined) {
      await this.setGroupInviteState(
        group.id,
        group.inviteState ?? "accepted",
        group.invitedByUserId,
      );
    }
    if (group.membershipEpoch !== undefined || group.membershipConfirmed !== undefined) {
      const e = group.membershipEpoch ?? null;
      const c = group.membershipConfirmed === undefined ? null : group.membershipConfirmed ? 1 : 0;
      await this.db.run(
        `INSERT INTO group_membership_state (group_id, epoch, confirmed) VALUES (?, COALESCE(?, 0), COALESCE(?, 0))
         ON CONFLICT(group_id) DO UPDATE SET epoch = COALESCE(?, epoch), confirmed = COALESCE(?, confirmed)`,
        [group.id, e, c, e, c],
      );
    }
  }

  async getGroup(id: string): Promise<LocalGroup | null> {
    const row = await this.db.getFirst<GroupRow>(`${GROUP_SELECT} WHERE g.id=?`, [id]);
    return row ? this.unsealGroup(row) : null;
  }

  async listGroups(): Promise<LocalGroup[]> {
    const rows = await this.db.getAll<GroupRow>(
      `${GROUP_SELECT} ORDER BY g.last_message_at DESC, g.created_at DESC`,
    );
    return rows.map((r) => this.unsealGroup(r));
  }

  async upsertMember(member: LocalGroupMember): Promise<void> {
    await this.db.run(
      `INSERT INTO local_group_members (
         group_id, user_id, username, role, joined_at, left_at
       ) VALUES (?,?,?,?,?,?)
       ON CONFLICT(group_id, user_id) DO UPDATE SET
         username=excluded.username,
         role=excluded.role,
         joined_at=excluded.joined_at,
         left_at=excluded.left_at`,
      [member.groupId, member.userId, member.username, member.role, member.joinedAt, member.leftAt],
    );
    if (member.serverDomain !== undefined) {
      await this.db.run(
        `UPDATE local_group_members SET server_domain = ? WHERE group_id = ? AND user_id = ?`,
        [member.serverDomain ?? null, member.groupId, member.userId],
      );
    }
    if (member.usernameSource !== undefined || member.usernameUpdatedAt !== undefined) {
      await this.db.run(
        `UPDATE local_group_members SET
           username_source = CASE WHEN ? = 1 THEN ? ELSE username_source END,
           username_updated_at = CASE WHEN ? = 1 THEN ? ELSE username_updated_at END
         WHERE group_id = ? AND user_id = ?`,
        [
          member.usernameSource !== undefined ? 1 : 0, member.usernameSource ?? "placeholder",
          member.usernameUpdatedAt !== undefined ? 1 : 0, member.usernameUpdatedAt ?? null,
          member.groupId, member.userId,
        ],
      );
    }
    const fields = [member.authState, member.reviewState, member.joinedEpoch, member.leftEpoch, member.pinnedMik];
    if (fields.every((f) => f === undefined)) return;
    const a = member.authState ?? null;
    const r = member.reviewState ?? null;
    const je = member.joinedEpoch ?? null;
    const le = member.leftEpoch === undefined ? null : member.leftEpoch;
    const clearLeft = member.leftEpoch === null ? 1 : 0;
    const mik = member.pinnedMik ?? null;
    await this.db.run(
      `INSERT INTO group_member_auth (group_id, user_id, auth_state, review_state, joined_epoch, left_epoch, pinned_mik)
       VALUES (?, ?, COALESCE(?, 'legacy'), COALESCE(?, 'legacy'), ?, ?, ?)
       ON CONFLICT(group_id, user_id) DO UPDATE SET
         auth_state = COALESCE(?, auth_state),
         review_state = COALESCE(?, review_state),
         joined_epoch = COALESCE(?, joined_epoch),
         left_epoch = CASE WHEN ? = 1 THEN NULL ELSE COALESCE(?, left_epoch) END,
         pinned_mik = COALESCE(?, pinned_mik)`,
      [member.groupId, member.userId, a, r, je, le, mik, a, r, je, clearLeft, le, mik],
    );
  }

  async listMembers(groupId: string, activeOnly = true): Promise<LocalGroupMember[]> {
    const rows = activeOnly
      ? await this.db.getAll<MemberRow>(
          `${MEMBER_SELECT} WHERE m.group_id=? AND m.left_at IS NULL AND ${NOT_QUARANTINED} ORDER BY m.joined_at ASC`,
          [groupId],
        )
      : await this.db.getAll<MemberRow>(`${MEMBER_SELECT} WHERE m.group_id=? ORDER BY m.joined_at ASC`, [groupId]);
    return rows.map(mapMember);
  }

  async markMemberLeft(groupId: string, userId: string, leftAt: number): Promise<void> {
    await this.db.run(`UPDATE local_group_members SET left_at=? WHERE group_id=? AND user_id=?`, [leftAt, groupId, userId]);
  }

  async setMemberAuth(groupId: string, userId: string, authState: MemberAuthState, reviewState?: MemberReviewState): Promise<void> {
    const r = reviewState ?? null;
    await this.db.run(
      `INSERT INTO group_member_auth (group_id, user_id, auth_state, review_state) VALUES (?, ?, ?, COALESCE(?, 'legacy'))
       ON CONFLICT(group_id, user_id) DO UPDATE SET auth_state = ?, review_state = COALESCE(?, review_state)`,
      [groupId, userId, authState, r, authState, r],
    );
  }

  async setMemberMik(groupId: string, userId: string, v: { mismatch: boolean; acceptedMik?: Uint8Array | null }): Promise<void> {
    const keep = v.acceptedMik === undefined ? 1 : 0;
    const acc = v.acceptedMik ?? null;
    await this.db.run(
      `INSERT INTO group_member_mik (group_id, user_id, accepted_mik, mismatch) VALUES (?, ?, ?, ?)
       ON CONFLICT(group_id, user_id) DO UPDATE SET
         mismatch = ?,
         accepted_mik = CASE WHEN ? = 1 THEN accepted_mik ELSE ? END`,
      [groupId, userId, acc, v.mismatch ? 1 : 0, v.mismatch ? 1 : 0, keep, acc],
    );
  }

  async setGroupTitle(groupId: string, title: string | null, updatedAt: number | null, actorUserId: string | null): Promise<void> {
    await this.db.run(
      `UPDATE local_groups SET title=?, title_updated_at=?, title_actor_user_id=? WHERE id=?`,
      [title, updatedAt, actorUserId, groupId],
    );
  }

  async setMemberUsername(groupId: string, userId: string, username: string, source: MemberUsernameSource, updatedAt: number | null, serverDomain?: string | null): Promise<void> {
    if (serverDomain !== undefined) {
      await this.db.run(
        `UPDATE local_group_members SET username=?, username_source=?, username_updated_at=?, server_domain=? WHERE group_id=? AND user_id=?`,
        [username, source, updatedAt, serverDomain, groupId, userId],
      );
    } else {
      await this.db.run(
        `UPDATE local_group_members SET username=?, username_source=?, username_updated_at=? WHERE group_id=? AND user_id=?`,
        [username, source, updatedAt, groupId, userId],
      );
    }
  }

  async setMemberUsernameSource(groupId: string, userId: string, source: MemberUsernameSource): Promise<void> {
    await this.db.run(
      `UPDATE local_group_members SET username_source=? WHERE group_id=? AND user_id=?`,
      [source, groupId, userId],
    );
  }

  async setGroupInviteState(groupId: string, state: GroupInviteState, invitedByUserId?: string | null): Promise<void> {
    if (invitedByUserId !== undefined) {
      await this.db.run(
        `UPDATE local_groups SET invite_state=?, invited_by_user_id=? WHERE id=?`,
        [state, invitedByUserId, groupId],
      );
    } else {
      await this.db.run(
        `UPDATE local_groups SET invite_state=? WHERE id=?`,
        [state, groupId],
      );
    }
  }

  async listActiveGroupIdsForMember(userId: string): Promise<string[]> {
    const rows = await this.db.getAll<{ group_id: string }>(
      `SELECT m.group_id FROM local_group_members m
       LEFT JOIN group_member_auth a ON a.group_id = m.group_id AND a.user_id = m.user_id
       WHERE m.user_id=? AND m.left_at IS NULL AND ${NOT_QUARANTINED}`,
      [userId],
    );
    return rows.map((r) => r.group_id);
  }

  async deleteGroup(id: string): Promise<void> {
    await this.db.run(`DELETE FROM group_member_auth WHERE group_id=?`, [id]);
    await this.db.run(`DELETE FROM group_member_mik WHERE group_id=?`, [id]);
    await this.db.run(`DELETE FROM group_membership_ops WHERE group_id=?`, [id]);
    await this.db.run(`DELETE FROM group_membership_state WHERE group_id=?`, [id]);
    await this.db.run(`DELETE FROM local_group_members WHERE group_id=?`, [id]);
    await this.db.run(`DELETE FROM local_groups WHERE id=?`, [id]);
  }

  async touchPreview(groupId: string, preview: string, at: number): Promise<void> {
    const g = await this.getGroup(groupId);
    if (!g) return;
    await this.upsertGroup({
      ...g,
      lastMessagePreview: preview.slice(0, 120),
      lastMessageAt: at,
    });
  }

  async listMembershipOps(groupId: string): Promise<StoredMembershipOp[]> {
    const rows = await this.db.getAll<{
      epoch: number;
      body: Uint8Array;
      signature: Uint8Array;
      signer_user_id: string;
      signer_device_id: string;
    }>(
      `SELECT epoch, body, signature, signer_user_id, signer_device_id FROM group_membership_ops WHERE group_id=? ORDER BY epoch ASC`,
      [groupId],
    );
    return rows.map((r) => ({
      epoch: r.epoch,
      body: new Uint8Array(r.body),
      signature: new Uint8Array(r.signature),
      signerUserId: r.signer_user_id,
      signerDeviceId: r.signer_device_id,
    }));
  }

  async deleteMembershipOps(groupId: string): Promise<void> {
    await this.db.run(`DELETE FROM group_membership_ops WHERE group_id=?`, [groupId]);
  }

  async deleteMember(groupId: string, userId: string): Promise<void> {
    await this.db.run(`DELETE FROM group_member_auth WHERE group_id=? AND user_id=?`, [groupId, userId]);
    await this.db.run(`DELETE FROM group_member_mik WHERE group_id=? AND user_id=?`, [groupId, userId]);
    await this.db.run(`DELETE FROM local_group_members WHERE group_id=? AND user_id=?`, [groupId, userId]);
  }

  async appendMembershipOps(groupId: string, ops: StoredMembershipOp[]): Promise<void> {
    if (ops.length === 0) return;
    await this.db.withTransaction(async () => {
      for (const o of ops) {
        await this.db.run(
          `INSERT INTO group_membership_ops (group_id, epoch, body, signature, signer_user_id, signer_device_id, applied_at)
           VALUES (?,?,?,?,?,?,?)`,
          [groupId, o.epoch, o.body, o.signature, o.signerUserId, o.signerDeviceId, Date.now()],
        );
      }
    });
  }
}

export class MemoryGroupStore implements IGroupStore {
  private groups = new Map<string, LocalGroup>();
  private members = new Map<string, LocalGroupMember>();
  private ops = new Map<string, StoredMembershipOp[]>();

  private mk(groupId: string, userId: string) {
    return `${groupId}|${userId}`;
  }

  private withDefaults(m: LocalGroupMember): LocalGroupMember {
    return {
      ...m,
      authState: m.authState ?? "legacy",
      reviewState: m.reviewState ?? "legacy",
      joinedEpoch: m.joinedEpoch ?? null,
      leftEpoch: m.leftEpoch ?? null,
      pinnedMik: m.pinnedMik ?? null,
      mikMismatch: m.mikMismatch ?? false,
      acceptedMik: m.acceptedMik ?? null,
      serverDomain: m.serverDomain ?? null,
      usernameSource: m.usernameSource ?? "placeholder",
      usernameUpdatedAt: m.usernameUpdatedAt ?? null,
    };
  }

  async upsertGroup(group: LocalGroup): Promise<void> {
    const prev = this.groups.get(group.id);
    this.groups.set(group.id, {
      ...group,
      homeServerDomain:
        group.homeServerDomain !== undefined ? group.homeServerDomain : (prev?.homeServerDomain ?? null),
      membershipEpoch: group.membershipEpoch ?? prev?.membershipEpoch ?? 0,
      membershipConfirmed: group.membershipConfirmed ?? prev?.membershipConfirmed ?? false,
      inviteState: group.inviteState ?? prev?.inviteState ?? "accepted",
      invitedByUserId:
        group.invitedByUserId !== undefined ? group.invitedByUserId : (prev?.invitedByUserId ?? null),
      title: group.title !== undefined ? group.title : (prev?.title ?? null),
      titleUpdatedAt: group.titleUpdatedAt !== undefined ? group.titleUpdatedAt : (prev?.titleUpdatedAt ?? null),
      titleActorUserId: group.titleActorUserId !== undefined ? group.titleActorUserId : (prev?.titleActorUserId ?? null),
    });
  }
  async getGroup(id: string): Promise<LocalGroup | null> {
    return this.groups.get(id) ?? null;
  }
  async listGroups(): Promise<LocalGroup[]> {
    return [...this.groups.values()].sort(
      (a, b) => b.lastMessageAt - a.lastMessageAt || b.createdAt - a.createdAt,
    );
  }
  async setGroupTitle(groupId: string, title: string | null, updatedAt: number | null, actorUserId: string | null): Promise<void> {
    const prev = this.groups.get(groupId);
    if (!prev) return;
    this.groups.set(groupId, { ...prev, title, titleUpdatedAt: updatedAt, titleActorUserId: actorUserId });
  }
  async setMemberUsername(groupId: string, userId: string, username: string, source: MemberUsernameSource, updatedAt: number | null, serverDomain?: string | null): Promise<void> {
    const key = this.mk(groupId, userId);
    const prev = this.members.get(key);
    if (!prev) return;
    this.members.set(key, { ...prev, username, usernameSource: source, usernameUpdatedAt: updatedAt, serverDomain: serverDomain !== undefined ? serverDomain : (prev.serverDomain ?? null) });
  }
  async setMemberUsernameSource(groupId: string, userId: string, source: MemberUsernameSource): Promise<void> {
    const key = this.mk(groupId, userId);
    const prev = this.members.get(key);
    if (!prev) return;
    this.members.set(key, { ...prev, usernameSource: source });
  }
  async setGroupInviteState(groupId: string, state: GroupInviteState, invitedByUserId?: string | null): Promise<void> {
    const prev = this.groups.get(groupId);
    if (!prev) return;
    this.groups.set(groupId, {
      ...prev,
      inviteState: state,
      invitedByUserId: invitedByUserId !== undefined ? invitedByUserId : (prev.invitedByUserId ?? null),
    });
  }
  async upsertMember(member: LocalGroupMember): Promise<void> {
    const key = this.mk(member.groupId, member.userId);
    const prev = this.members.get(key);
    const merged: LocalGroupMember = { ...member };
    for (const k of ["authState", "reviewState", "joinedEpoch", "pinnedMik", "mikMismatch", "acceptedMik"] as const) {
      if (merged[k] === undefined || merged[k] === null) (merged as Record<string, unknown>)[k] = prev?.[k];
    }
    if (merged.leftEpoch === undefined) merged.leftEpoch = prev?.leftEpoch;
    if (merged.serverDomain === undefined) merged.serverDomain = prev?.serverDomain ?? null;
    if (merged.usernameSource === undefined) merged.usernameSource = prev?.usernameSource ?? "placeholder";
    if (merged.usernameUpdatedAt === undefined) merged.usernameUpdatedAt = prev?.usernameUpdatedAt ?? null;
    this.members.set(key, this.withDefaults(merged));
  }
  async listMembers(groupId: string, activeOnly = true): Promise<LocalGroupMember[]> {
    return [...this.members.values()]
      .filter((m) => m.groupId === groupId && (!activeOnly || (m.leftAt == null && m.authState !== "quarantine")))
      .sort((a, b) => a.joinedAt - b.joinedAt)
      .map((m) => ({ ...m }));
  }
  async markMemberLeft(groupId: string, userId: string, leftAt: number): Promise<void> {
    const m = this.members.get(this.mk(groupId, userId));
    if (m) this.members.set(this.mk(groupId, userId), { ...m, leftAt });
  }
  async setMemberAuth(groupId: string, userId: string, authState: MemberAuthState, reviewState?: MemberReviewState): Promise<void> {
    const m = this.members.get(this.mk(groupId, userId));
    if (!m) return;
    this.members.set(this.mk(groupId, userId), { ...m, authState, reviewState: reviewState ?? m.reviewState });
  }
  async setMemberMik(groupId: string, userId: string, v: { mismatch: boolean; acceptedMik?: Uint8Array | null }): Promise<void> {
    const m = this.members.get(this.mk(groupId, userId));
    if (!m) return;
    this.members.set(this.mk(groupId, userId), {
      ...m,
      mikMismatch: v.mismatch,
      acceptedMik: v.acceptedMik === undefined ? m.acceptedMik : (v.acceptedMik?.slice() ?? null),
    });
  }

  async listActiveGroupIdsForMember(userId: string): Promise<string[]> {
    return [...this.members.values()]
      .filter((m) => m.userId === userId && m.leftAt == null && m.authState !== "quarantine")
      .map((m) => m.groupId);
  }

  async deleteGroup(id: string): Promise<void> {
    this.groups.delete(id);
    this.ops.delete(id);
    for (const [k, m] of this.members) if (m.groupId === id) this.members.delete(k);
  }

  async touchPreview(groupId: string, preview: string, at: number): Promise<void> {
    const g = this.groups.get(groupId);
    if (!g) return;
    this.groups.set(groupId, {
      ...g,
      lastMessagePreview: preview.slice(0, 120),
      lastMessageAt: at,
    });
  }

  async listMembershipOps(groupId: string): Promise<StoredMembershipOp[]> {
    return (this.ops.get(groupId) ?? []).map((o) => ({ ...o, body: o.body.slice(), signature: o.signature.slice() }));
  }

  async deleteMembershipOps(groupId: string): Promise<void> {
    this.ops.delete(groupId);
  }

  async deleteMember(groupId: string, userId: string): Promise<void> {
    this.members.delete(this.mk(groupId, userId));
  }

  async appendMembershipOps(groupId: string, ops: StoredMembershipOp[]): Promise<void> {
    const cur = this.ops.get(groupId) ?? [];
    for (const o of ops) {
      if (cur.some((c) => c.epoch === o.epoch)) throw new Error(`membership epoch ${o.epoch} already stored`);
      cur.push({ ...o, body: o.body.slice(), signature: o.signature.slice() });
    }
    cur.sort((a, b) => a.epoch - b.epoch);
    this.ops.set(groupId, cur);
  }
}
