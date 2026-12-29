import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  groupMessageRequestsBySender,
  type GroupedMessageRequest,
} from "@/lib/chat/message-requests";
import type { QuarantinedEnvelope } from "@/lib/db/envelope-quarantine-store";
import type { Conversation } from "@/lib/db/types";
import { useAppServices } from "@/lib/services/app-services-context";

export function useMessageRequests() {
  const { syncService } = useAppServices();
  const [requests, setRequests] = useState<QuarantinedEnvelope[]>([]);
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
    if (!syncService?.listMessageRequests) {
      if (mountedRef.current) {
        setRequests([]);
        setLoading(false);
      }
      return;
    }
    try {
      const list = await syncService.listMessageRequests();
      if (mountedRef.current && seq === seqRef.current) {
        setRequests(list);
      }
    } catch {
      // Keep previous list on transient lock/DB errors.
    } finally {
      if (mountedRef.current && seq === seqRef.current) {
        setLoading(false);
      }
    }
  }, [syncService]);

  useFocusEffect(
    useCallback(() => {
      void refresh();
    }, [refresh]),
  );

  useEffect(() => {
    if (!syncService?.onMessageRequestsChanged) return;
    const off = syncService.onMessageRequestsChanged(() => {
      void refresh();
    });
    return off;
  }, [syncService, refresh]);

  const groupedRequests = useMemo(
    () => groupMessageRequestsBySender(requests),
    [requests],
  );

  const acceptSender = useCallback(
    async (
      target: GroupedMessageRequest | string[],
    ): Promise<Conversation | null> => {
      const ids = Array.isArray(target) ? target : target.quarantineIds;
      if (ids.length === 0) return null;

      let conv: Conversation | null = null;
      if (syncService?.acceptMessageRequestsFromSender) {
        conv = await syncService.acceptMessageRequestsFromSender(ids);
      } else if (syncService?.acceptMessageRequest) {
        for (const id of ids) {
          const res = await syncService.acceptMessageRequest(id);
          if (res) conv = res;
        }
      }
      await refresh();
      return conv;
    },
    [syncService, refresh],
  );

  const rejectSender = useCallback(
    async (target: GroupedMessageRequest | string[]): Promise<void> => {
      const ids = Array.isArray(target) ? target : target.quarantineIds;
      if (ids.length === 0) return;

      if (syncService?.rejectMessageRequestsFromSender) {
        await syncService.rejectMessageRequestsFromSender(ids);
      } else if (syncService?.rejectMessageRequest) {
        for (const id of ids) {
          await syncService.rejectMessageRequest(id);
        }
      }
      await refresh();
    },
    [syncService, refresh],
  );

  const blockSender = useCallback(
    async (
      target: Pick<
        GroupedMessageRequest,
        "senderUserId" | "senderDeviceId" | "senderUsername" | "quarantineIds"
      >,
    ): Promise<void> => {
      if (syncService?.blockSender) {
        await syncService.blockSender({
          senderUserId: target.senderUserId,
          senderDeviceId: target.senderDeviceId,
          senderUsername: target.senderUsername,
          quarantineIds: target.quarantineIds,
        });
      }
      await refresh();
    },
    [syncService, refresh],
  );

  return {
    requests,
    groupedRequests,
    loading,
    refresh,
    acceptSender,
    rejectSender,
    blockSender,
  };
}
