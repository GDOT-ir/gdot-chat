import React from "react";
import { act, renderHook, waitFor } from "@testing-library/react-native";

import { useReactions } from "@/hooks/use-reactions";
import type { Reaction } from "@/components/reactions/types";
import { AppServicesProvider } from "@/lib/services/app-services-context";
import { MemoryReactionStore } from "@/lib/test/memory-stores";
import { mockAppServices, randomId } from "./helpers";

function makeScopedReactionStore(conversationForMessage: Record<string, string>) {
  const inner = new MemoryReactionStore();
  return {
    toggle: inner.toggle.bind(inner),
    apply: inner.apply.bind(inner),
    listForMessage: inner.listForMessage.bind(inner),
    deleteForMessage: inner.deleteForMessage.bind(inner),
    userHasReaction: async (messageId: string, emoji: string, userId: string) => {
      const list = await inner.listForMessage(messageId);
      return list.some((r) => r.emoji === emoji && r.users.includes(userId));
    },
    listForConversation: async (conversationId: string) => {
      const map = new Map<string, Reaction[]>();
      for (const [msgId, convId] of Object.entries(conversationForMessage)) {
        if (convId !== conversationId) continue;
        const list = await inner.listForMessage(msgId);
        if (list.length > 0) map.set(msgId, list);
      }
      return map;
    },
  };
}

describe("N4-12: useReactions reads and writes directly from SQLCipher (no Zustand cache)", () => {
  it("hydrates from reactionStore, applies 1:1 & group reactions, reverts on send failure, and isolates conversations", async () => {
    const userId = randomId("usr");
    const convA = randomId("convA");
    const convB = randomId("convB");
    const msgA = randomId("msgA");
    const msgB = randomId("msgB");
    const reactionStore = makeScopedReactionStore({ [msgA]: convA, [msgB]: convB });
    await reactionStore.apply(msgA, "🔥", "peer-1", "add");
    await reactionStore.apply(msgB, "🎉", "peer-2", "add");

    let reactionHandler: ((cid: string) => void) | null = null;
    const sendReactionMock = jest.fn(async () => undefined);
    const services = mockAppServices({
      reactionStore,
      identityStore: {
        getLocalIdentity: jest.fn(async () => ({ userId, deviceId: "dev-1" })),
      },
      syncService: {
        setReactionAppliedHandler: jest.fn((cb: ((cid: string) => void) | null) => {
          reactionHandler = cb;
        }),
        sendReaction: sendReactionMock,
      },
    } as never);

    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <AppServicesProvider value={services}>{children}</AppServicesProvider>
    );

    const { result, rerender } = await renderHook(
      ({ conversationId, groupId }: { conversationId: string | undefined; groupId?: string }) =>
        useReactions({ conversationId, groupId }),
      { initialProps: { conversationId: convA, groupId: undefined as string | undefined }, wrapper },
    );

    await waitFor(() => {
      expect(result.current.currentUserId).toBe(userId);
      expect(result.current.reactionsByMessageId[msgA]).toEqual([
        { emoji: "🔥", users: ["peer-1"], count: 1 },
      ]);
    });
    expect(result.current.reactionsByMessageId[msgB]).toBeUndefined();

    // Add reaction in 1:1 room: persists to SQLCipher and calls syncService.
    await act(async () => {
      await result.current.sendReaction(msgA, "👍", "dev-peer", "env-1", "cli-1");
    });
    expect(sendReactionMock).toHaveBeenCalledWith({
      conversationId: convA,
      targetServerEnvelopeId: "env-1",
      targetClientMessageId: "cli-1",
      emoji: "👍",
      op: "add",
    });
    expect(result.current.reactionsByMessageId[msgA]).toEqual([
      { emoji: "🔥", users: ["peer-1"], count: 1 },
      { emoji: "👍", users: [userId], count: 1 },
    ]);

    // Send failure reverts both SQLCipher and hook state.
    sendReactionMock.mockRejectedValueOnce(new Error("offline"));
    await act(async () => {
      await result.current.sendReaction(msgA, "❤️", "dev-peer", "env-1", "cli-1");
    });
    expect(await reactionStore.userHasReaction(msgA, "❤️", userId)).toBe(false);
    expect(result.current.reactionsByMessageId[msgA]?.some((r) => r.emoji === "❤️")).toBe(false);

    // Inbound reaction event triggers SQLCipher re-hydration for active conversation only.
    await reactionStore.apply(msgA, "👏", "peer-1", "add");
    await act(async () => {
      reactionHandler?.(convB); // unrelated conversation ignored
    });
    expect(result.current.reactionsByMessageId[msgA]?.some((r) => r.emoji === "👏")).toBe(false);
    await act(async () => {
      reactionHandler?.(convA);
    });
    await waitFor(() => {
      expect(result.current.reactionsByMessageId[msgA]?.some((r) => r.emoji === "👏")).toBe(true);
    });

    // Switching to a group conversation clears convA state and passes groupId on send.
    await rerender({ conversationId: convB, groupId: convB });
    await waitFor(() => {
      expect(result.current.reactionsByMessageId[msgA]).toBeUndefined();
      expect(result.current.reactionsByMessageId[msgB]).toEqual([
        { emoji: "🎉", users: ["peer-2"], count: 1 },
      ]);
    });

    await act(async () => {
      await result.current.sendReaction(msgB, "🚀", "", "env-b", "cli-b");
    });
    expect(sendReactionMock).toHaveBeenLastCalledWith({
      conversationId: convB,
      targetServerEnvelopeId: "env-b",
      targetClientMessageId: "cli-b",
      emoji: "🚀",
      op: "add",
      groupId: convB,
    });
  });
});
