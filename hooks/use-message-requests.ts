import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  groupMessageRequestsBySender,
  type GroupedMessageRequest,
} from "@/lib/chat/message-requests";
import type { QuarantinedEnvelopeMetadata } from "@/lib/db/envelope-quarantine-store";
import { getListSessionGeneration, useListSessionReset } from "@/lib/chat/list-session";
import type { Conversation } from "@/lib/db/types";
import { useAppServices } from "@/lib/services/app-services-context";

function sameRequests(
  a: readonly QuarantinedEnvelopeMetadata[],
  b: readonly QuarantinedEnvelopeMetadata[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.id !== y.id ||
      x.senderUserId !== y.senderUserId ||
      x.senderDeviceId !== y.senderDeviceId ||
      x.senderUsername !== y.senderUsername ||
      x.status !== y.status ||
      x.createdAt !== y.createdAt ||
      x.updatedAt !== y.updatedAt ||
      x.expiresAt !== y.expiresAt
    ) {
      return false;
    }
  }
  return true;
}

export function useMessageRequests() {
  const { syncService } = useAppServices();
  const [requests, setRequests] = useState<QuarantinedEnvelopeMetadata[]>([]);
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
    const generation = getListSessionGeneration();
    const fresh = () =>
      mountedRef.current && seq === seqRef.current && generation === getListSessionGeneration();
    const listMetadata = syncService?.listMessageRequestMetadata;
    if (!listMetadata && !syncService?.listMessageRequests) {
      if (mountedRef.current) {
        setRequests((prev) => (prev.length === 0 ? prev : []));
        setLoading(false);
      }
      return;
    }
    try {
      // Metadata-only scan: the list shows sender / count, never ciphertext.
      const list = listMetadata
        ? await listMetadata.call(syncService)
        : await syncService.listMessageRequests();
      if (fresh()) {
        setRequests((prev) => (sameRequests(prev, list) ? prev : list));
      }
    } catch {
      // Keep previous list on transient lock/DB errors.
    } finally {
      if (fresh()) {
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

  useListSessionReset(
    useCallback(() => {
      seqRef.current += 1;
      setRequests([]);
      setLoading(true);
    }, []),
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
