/**
 * Phase 3 round 2b: compares the master identity key (MIK) the signed membership chain pinned for
 * each group member with that member's CURRENT verified MIK on this phone.
 *
 * A mismatch is handled like the 1:1 / group identity-key-change flow: one deduped system line in
 * the group, and the member gets no sender key from this phone (GroupSenderKeyService's
 * shouldShareWith reads `mikMismatch`) until the user accepts the new safety number. The guard
 * never re-pins on its own: only accept() (wired to "accept new identity" / "mark verified" on the
 * safety-number screen) records the key the user accepted for that member.
 */
import type { IGroupStore, LocalGroupMember } from "@/lib/db/group-store";
import { bytesEqual, bytesToHex } from "@/lib/identity/bytes";

export type GroupMikGuardDeps = {
  groupStore: Pick<IGroupStore, "listMembers" | "listActiveGroupIdsForMember" | "setMemberMik">;
  /** The member's current master identity key as verified on this phone, or null if unknown yet. */
  currentMik: (userId: string) => Promise<Uint8Array | null>;
  localUserId: () => string | null | Promise<string | null>;
  /** Deduped group system line. */
  notice: (groupId: string, text: string, dedupeKey: string) => Promise<void>;
};

export type MikCheck = "ok" | "mismatch" | "unknown";

export const GROUP_MIK_MISMATCH_TEXT = (name: string) =>
  `${name}'s identity key is not the one this group's members signed in. Messages to them are paused until you check the new safety number.`;

export class GroupMikGuard {
  constructor(private readonly d: GroupMikGuardDeps) {}

  /**
   * Check one member. Returns what was found and whether the stored state flipped to mismatch
   * (`newMismatch`: the caller rotates its sender key so the member loses access to new messages).
   */
  async checkMember(
    groupId: string,
    userId: string,
    row?: LocalGroupMember,
  ): Promise<{ result: MikCheck; newMismatch: boolean }> {
    const me = await this.d.localUserId();
    const m = row ?? (await this.d.groupStore.listMembers(groupId, false)).find((x) => x.userId === userId);
    if (!m || userId === me || !m.pinnedMik || m.authState !== "member" || m.leftAt != null) {
      return { result: "ok", newMismatch: false };
    }
    let cur: Uint8Array | null = null;
    try {
      cur = await this.d.currentMik(userId);
    } catch {
      cur = null;
    }
    if (!cur) return { result: "unknown", newMismatch: false };
    const mismatch = !bytesEqual(cur, m.pinnedMik) && !(m.acceptedMik && bytesEqual(cur, m.acceptedMik));
    const was = !!m.mikMismatch;
    if (mismatch !== was) await this.d.groupStore.setMemberMik?.(groupId, userId, { mismatch });
    if (mismatch && !was) {
      await this.d
        .notice(groupId, GROUP_MIK_MISMATCH_TEXT(m.username || "A member"), `gmik:${groupId}:${userId}:${bytesToHex(cur)}`)
        .catch(() => undefined);
    }
    return { result: mismatch ? "mismatch" : "ok", newMismatch: mismatch && !was };
  }

  /** Check every signed-in member of a group; returns the users that just became mismatched. */
  async checkGroup(groupId: string): Promise<string[]> {
    const out: string[] = [];
    for (const m of await this.d.groupStore.listMembers(groupId, true)) {
      const r = await this.checkMember(groupId, m.userId, m);
      if (r.newMismatch) out.push(m.userId);
    }
    return out;
  }

  /**
   * The user accepted `userId`'s current identity (new safety number). Records that key as accepted
   * in every group where it did not match, and returns those group ids (share our key again there).
   */
  async accept(userId: string): Promise<string[]> {
    const cur = await this.d.currentMik(userId).catch(() => null);
    if (!cur) return [];
    const released: string[] = [];
    for (const groupId of await this.d.groupStore.listActiveGroupIdsForMember(userId)) {
      const m = (await this.d.groupStore.listMembers(groupId, false)).find((x) => x.userId === userId);
      if (!m?.pinnedMik || bytesEqual(cur, m.pinnedMik)) {
        if (m?.mikMismatch) await this.d.groupStore.setMemberMik?.(groupId, userId, { mismatch: false });
        continue;
      }
      await this.d.groupStore.setMemberMik?.(groupId, userId, { mismatch: false, acceptedMik: cur.slice() });
      if (m.mikMismatch) released.push(groupId);
    }
    return released;
  }
}
