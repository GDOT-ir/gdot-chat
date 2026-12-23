/**
 * Phase 3 round 1 — the chat list refreshes while it is open when messages change (a read on
 * another own device clears a badge; a message sent elsewhere moves a chat up). Coalesced.
 */
import { act, renderHook, waitFor } from "@testing-library/react-native";

import { useConversations } from "@/hooks/use-conversations";
import { MessageChangeBus } from "@/lib/chat/message-change-bus";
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

function chat(unread: number): Conversation {
  return {
    id: uid("chat"),
    peerUserId: uid("user"),
    peerUsername: uid("name"),
    peerDeviceId: uid("dev"),
    lastMessagePreview: "",
    lastMessageAt: 1,
    unreadCount: unread,
  };
}

describe("useConversations: live refresh", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it("a burst of message changes reloads the list once; the new badge shows", async () => {
    const store = new MemoryConversationStore();
    const c = chat(3);
    await store.upsert(c);
    const listAll = jest.spyOn(store, "listAll");
    const bus = new MessageChangeBus();
    (useAppServices as jest.Mock).mockReturnValue({
      conversationStore: store,
      syncService: { onMessagesChanged: (l: (ids: readonly string[] | null) => void) => bus.subscribe(l) },
    });
    const { result, unmount } = await renderHook(() => useConversations());
    await waitFor(() => expect(result.current.conversations[0]?.unreadCount).toBe(3));
    const before = listAll.mock.calls.length;

    await store.upsert({ ...c, unreadCount: 0 });
    await act(() => {
      for (let i = 0; i < 5; i++) bus.emit(c.id);
    });
    await act(async () => {
      jest.advanceTimersByTime(200);
    });
    await waitFor(() => expect(result.current.conversations[0]?.unreadCount).toBe(0));
    expect(listAll.mock.calls.length - before).toBe(1);
    await unmount();
    expect(bus.listenerCount()).toBe(0);
  });

  it("works without a sync service (no subscription, no crash)", async () => {
    const store = new MemoryConversationStore();
    await store.upsert(chat(1));
    (useAppServices as jest.Mock).mockReturnValue({ conversationStore: store });
    const { result } = await renderHook(() => useConversations());
    await waitFor(() => expect(result.current.conversations).toHaveLength(1));
  });
});
