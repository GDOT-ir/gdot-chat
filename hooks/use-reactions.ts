import { devWarn } from "@/lib/ui/logger";
import * as Haptics from "expo-haptics";
import { useCallback, useEffect, useRef, useState } from "react";

import type { Reaction } from "@/components/reactions/types";
import { useAppServices } from "@/lib/services/app-services-context";

export type UseReactionsOptions = {
  conversationId: string | undefined;
  /** When set, reactions fan out via Sender Keys. */
  groupId?: string;
};

export function useReactions({ conversationId, groupId }: UseReactionsOptions) {
  const { reactionStore, identityStore, syncService } = useAppServices();
  const [reactionsByMessageId, setReactionsByMessageId] = useState<
    Record<string, Reaction[]>
  >({});
  const reactionsRef = useRef<Record<string, Reaction[]>>({});
  const hydrateSeqRef = useRef(0);
  const [currentUserId, setCurrentUserId] = useState("");

  const updateAll = useCallback((next: Record<string, Reaction[]>) => {
    reactionsRef.current = next;
    setReactionsByMessageId(next);
  }, []);

  const updateMessage = useCallback(
    (messageId: string, reactions: Reaction[]) => {
      setReactionsByMessageId((prev) => {
        const next = { ...prev, [messageId]: reactions };
        reactionsRef.current = next;
        return next;
      });
    },
    [],
  );

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const identity = await identityStore.getLocalIdentity();
      if (!cancelled) {
        setCurrentUserId(identity?.userId ?? "");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [identityStore]);

  const hydrateFromDb = useCallback(async () => {
    const seq = ++hydrateSeqRef.current;
    if (!conversationId) {
      updateAll({});
      return;
    }
    const map = await reactionStore.listForConversation(conversationId);
    if (seq !== hydrateSeqRef.current) return;
    const record: Record<string, Reaction[]> = {};
    for (const [messageId, reactions] of map) {
      record[messageId] = reactions;
    }
    updateAll(record);
  }, [conversationId, reactionStore, updateAll]);

  useEffect(() => {
    let cancelled = false;
    const seq = ++hydrateSeqRef.current;
    if (!conversationId) {
      Promise.resolve().then(() => {
        if (!cancelled && seq === hydrateSeqRef.current) updateAll({});
      });
      return () => {
        cancelled = true;
      };
    }
    void reactionStore.listForConversation(conversationId).then((map) => {
      if (cancelled || seq !== hydrateSeqRef.current) return;
      const record: Record<string, Reaction[]> = {};
      for (const [messageId, reactions] of map) {
        record[messageId] = reactions;
      }
      updateAll(record);
    });
    return () => {
      cancelled = true;
    };
  }, [conversationId, reactionStore, updateAll]);

  useEffect(() => {
    if (!conversationId) return;
    const handler = (changedConversationId: string) => {
      if (changedConversationId !== conversationId) return;
      void hydrateFromDb();
    };
    syncService.setReactionAppliedHandler(handler);
    return () => syncService.setReactionAppliedHandler(null);
  }, [conversationId, hydrateFromDb, syncService]);

  const sendReaction = useCallback(
    async (
      messageId: string,
      emoji: string,
      _recipientDeviceId: string,
      serverEnvelopeId?: string,
      clientMessageId?: string,
    ) => {
      if (!conversationId || !currentUserId) return;
      if (!serverEnvelopeId && !clientMessageId) {
        if (__DEV__) {
          devWarn(
            "[useReactions] cannot send E2EE reaction without serverEnvelopeId",
          );
        }
        return;
      }

      const previous = reactionsRef.current[messageId] ?? [];

      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);

      const had = await reactionStore.userHasReaction(
        messageId,
        emoji,
        currentUserId,
      );
      const op = had ? "remove" : "add";

      let applied = false;
      try {
        const reactions = await reactionStore.apply(
          messageId,
          emoji,
          currentUserId,
          op,
        );
        applied = true;
        updateMessage(messageId, reactions);

        await syncService.sendReaction({
          conversationId,
          // Legacy field stays filled (older apps look it up as a server envelope id).
          targetServerEnvelopeId: serverEnvelopeId ?? clientMessageId!,
          targetClientMessageId: clientMessageId,
          emoji,
          op,
          ...(groupId ? { groupId } : {}),
        });
      } catch {
        if (applied) {
          const reverted = await reactionStore.apply(
            messageId,
            emoji,
            currentUserId,
            op === "add" ? "remove" : "add",
          );
          updateMessage(messageId, reverted);
        } else {
          updateMessage(messageId, previous);
        }
      }
    },
    [
      conversationId,
      groupId,
      currentUserId,
      reactionStore,
      updateMessage,
      syncService,
    ],
  );

  return {
    reactionsByMessageId,
    sendReaction,
    hydrateFromDb,
    currentUserId,
  };
}
