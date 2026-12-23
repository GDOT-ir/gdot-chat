/**
 * Group anchor rows (parent rows that group messages need in the `conversations` table) are not
 * chats: the chat list hook must not return them, while real 1:1 chats stay. Memory store, fresh
 * ids per test.
 */
import { renderHook, waitFor } from "@testing-library/react-native";

import { useConversations } from "@/hooks/use-conversations";
import type { Conversation } from "@/lib/db/types";
import { useAppServices } from "@/lib/services/app-services-context";
import { MemoryConversationStore } from "@/lib/test/memory-stores";

jest.mock("@/lib/services/app-services-context", () => ({
  useAppServices: jest.fn(),
}));
jest.mock("@react-navigation/native", () => {
  const React = jest.requireActual("react");
  return { useFocusEffect: (cb: () => void) => React.useEffect(cb, [cb]) };
});

let seq = 0;
const uid = (p: string) => p + "-" + Date.now().toString(36) + "-" + ++seq;

function row(over: Partial<Conversation>): Conversation {
  return {
    id: uid("id"),
    peerUserId: uid("user"),
    peerUsername: uid("name"),
    peerDeviceId: uid("dev"),
    lastMessagePreview: "",
    lastMessageAt: 1,
    unreadCount: 0,
    ...over,
  };
}

describe("useConversations: group anchors are hidden", () => {
  it("returns only real 1:1 chats", async () => {
    const store = new MemoryConversationStore();
    const bob = row({ peerUsername: "bob-" + uid("b") });
    const carol = row({ peerUsername: "carol-" + uid("c") });
    const groupId = uid("group");
    const anchor = row({ id: groupId, peerUserId: "group:" + groupId, peerUsername: "group", peerDeviceId: "group" });
    for (const c of [bob, carol, anchor]) await store.upsert(c);
    (useAppServices as jest.Mock).mockReturnValue({ conversationStore: store });

    const { result } = await renderHook(() => useConversations());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.conversations.map((c) => c.id).sort()).toEqual([bob.id, carol.id].sort());
  });

  it("a list with only anchors is empty", async () => {
    const store = new MemoryConversationStore();
    for (let i = 0; i < 3; i++) {
      const g = uid("group");
      await store.upsert(row({ id: g, peerUserId: "group:" + g, peerUsername: "group", peerDeviceId: "group" }));
    }
    (useAppServices as jest.Mock).mockReturnValue({ conversationStore: store });
    const { result } = await renderHook(() => useConversations());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.conversations).toEqual([]);
  });
});
