import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { emitGroupInvitesChanged, onGroupInvitesChanged } from "@/lib/chat/group-invite-bus";
import type { LocalGroup } from "@/lib/db/group-store";
import { useAppServices } from "@/lib/services/app-services-context";

/**
 * FEAT-29 Option 3: Live list and actions for pending group invite requests stored in SQLCipher.
 */
export function useGroupInvites() {
  const { groupStore, groupsApi, groupSenderKeyService, blockedSenderStore, groupSyncService } =
    useAppServices();
  const [pendingGroups, setPendingGroups] = useState<LocalGroup[]>([]);
  const [loading, setLoading] = useState(true);
  const mountedRef = useRef(true);
  const seqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    const seq = ++seqRef.current;
    try {
      const all = await groupStore.listGroups();
      const pending = all.filter((g) => g.inviteState === "pending");
      if (mountedRef.current && seq === seqRef.current) {
        setPendingGroups(pending);
      }
    } catch {
      // Keep previous list on transient lock/DB errors.
    } finally {
      if (mountedRef.current && seq === seqRef.current) setLoading(false);
    }
  }, [groupStore]);

  useFocusEffect(
    useCallback(() => {
      void refresh();
    }, [refresh]),
  );

  useEffect(() => onGroupInvitesChanged(() => void refresh()), [refresh]);

  const pendingGroupIds = useMemo(
    () => new Set(pendingGroups.map((g) => g.id)),
    [pendingGroups],
  );

  const acceptGroup = useCallback(
    async (groupId: string): Promise<void> => {
      if (groupStore.setGroupInviteState) {
        await groupStore.setGroupInviteState(groupId, "accepted");
      } else {
        const g = await groupStore.getGroup(groupId);
        if (g) await groupStore.upsertGroup({ ...g, inviteState: "accepted" });
      }
      // Now that the user accepted, distribute our sender key and request catch-up.
      await groupSenderKeyService?.distributeOwnKey(groupId).catch(() => undefined);
      await groupSenderKeyService?.requestCatchUp(groupId).catch(() => undefined);
      emitGroupInvitesChanged();
      await refresh();
    },
    [groupStore, groupSenderKeyService, refresh],
  );

  const leaveGroup = useCallback(
    async (groupId: string): Promise<void> => {
      await groupsApi.leave(groupId);
      if (groupStore.deleteGroup) {
        await groupStore.deleteGroup(groupId).catch(() => undefined);
      } else if (groupStore.setGroupInviteState) {
        await groupStore.setGroupInviteState(groupId, "accepted");
      }
      void groupSyncService?.syncGroup(groupId).catch(() => undefined);
      emitGroupInvitesChanged();
      await refresh();
    },
    [groupsApi, groupStore, groupSyncService, refresh],
  );

  const leaveAndBlockGroup = useCallback(
    async (groupId: string, adderUserId?: string | null): Promise<void> => {
      await groupsApi.leave(groupId);
      if (adderUserId && blockedSenderStore) {
        await blockedSenderStore.block({
          senderUserId: adderUserId,
          blockedAtMs: Date.now(),
        });
      }
      if (groupStore.deleteGroup) {
        await groupStore.deleteGroup(groupId).catch(() => undefined);
      }
      void groupSyncService?.syncGroup(groupId).catch(() => undefined);
      emitGroupInvitesChanged();
      await refresh();
    },
    [groupsApi, blockedSenderStore, groupStore, groupSyncService, refresh],
  );

  return {
    pendingGroups,
    pendingGroupIds,
    loading,
    refresh,
    acceptGroup,
    leaveGroup,
    leaveAndBlockGroup,
  };
}
