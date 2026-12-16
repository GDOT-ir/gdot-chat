import { useFocusEffect } from "@react-navigation/native";
import { useCallback, useEffect, useState } from "react";

import { isGroupAnchor } from "@/lib/db/conversation-store";
import type { Conversation } from "@/lib/db/types";
import { useAppServices } from "@/lib/services/app-services-context";

export function useConversations() {
  const { conversationStore, syncService } = useAppServices();
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [loading, setLoading] = useState(true);

  const reload = useCallback(async () => {
    try {
      const list = await conversationStore.listAll();
      // Group messages need a parent row in `conversations` (foreign key); those anchor rows are
      // not chats and are listed from the group store instead.
      setConversations(list.filter((c) => !isGroupAnchor(c)));
    } finally {
      setLoading(false);
    }
  }, [conversationStore]);

  useFocusEffect(
    useCallback(() => {
      void reload();
    }, [reload]),
  );

  // Phase 3 round 1: badges / previews change while this list is open (a read on another own
  // device, a message sent elsewhere) — refresh, coalesced, on message changes.
  useEffect(() => {
    if (!syncService?.onMessagesChanged) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const off = syncService.onMessagesChanged(() => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        void reload().catch(() => undefined);
      }, 150);
    });
    return () => {
      if (timer) clearTimeout(timer);
      off();
    };
  }, [syncService, reload]);

  return { conversations, loading, reload };
}
