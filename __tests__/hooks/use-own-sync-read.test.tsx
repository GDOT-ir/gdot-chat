/**
 * Phase 3 round 1 — showing messages marks them read and tells our other devices.
 * The hook is shared by ChatRoom (1:1) and GroupRoom (group), so both are covered here with the
 * same cases (parity). Memory stores, fresh ids per test.
 */
import { renderHook, waitFor } from "@testing-library/react-native";

import { useConversationMessages } from "@/hooks/use-conversation-messages";
import type { LocalMessage } from "@/lib/db/types";
import { useAppServices } from "@/lib/services/app-services-context";
import { MemoryAttachmentStore, MemoryMessageStore } from "@/lib/test/memory-stores";

jest.mock("@/lib/services/app-services-context", () => ({
  useAppServices: jest.fn(),
}));
jest.mock("@/lib/providers/app-lock-provider", () => ({
  useAppLock: () => ({ dbReady: true, lockEpoch: 0 }),
}));

let seq = 0;
const uid = (p: string) => p + "-" + Date.now().toString(36) + "-" + ++seq;

function row(conversationId: string, over: Partial<LocalMessage> = {}): LocalMessage {
  return {
    id: uid("msg"),
    clientId: uid("client"),
    conversationId,
    direction: "incoming",
    kind: "text",
    plaintext: uid("text"),
    status: "delivered",
    senderDeviceId: uid("dev"),
    senderUserId: uid("user"),
    createdAt: 1000 + seq,
    ...over,
  };
}

function services(opts: { withSync: boolean }) {
  const messageStore = new MemoryMessageStore();
  const markMessagesRead = jest.fn(async (_c: string, m: readonly LocalMessage[]) => m.length);
  const markDisplayed = jest.fn(async (ids: string[]) => ids.length);
  (useAppServices as jest.Mock).mockReturnValue({
    messageStore,
    attachmentStore: new MemoryAttachmentStore(),
    mediaVault: { registerForPlayback: jest.fn(async () => true), clearOnLock: jest.fn(async () => undefined) },
    disappearing: { markDisplayed, onChange: () => () => undefined },
    syncService: opts.withSync ? { markMessagesRead } : {},
  });
  return { messageStore, markMessagesRead, markDisplayed };
}

describe.each([["1:1 chat (ChatRoom)"], ["group chat (GroupRoom)"]])("%s: reading on screen", () => {
  it("marks only the shown incoming messages read, once, through the sync service", async () => {
    const s = services({ withSync: true });
    const cid = uid("chat");
    const inA = row(cid);
    const inB = row(cid);
    await s.messageStore.insert(inA);
    await s.messageStore.insert(inB);
    await s.messageStore.insert(row(cid, { direction: "outgoing", status: "sent" }));
    await s.messageStore.insert(row(cid, { kind: "system" }));

    const { result, rerender } = await renderHook(() => useConversationMessages(cid));
    await waitFor(() => expect(s.markMessagesRead).toHaveBeenCalledTimes(1));
    const [chatId, marked] = s.markMessagesRead.mock.calls[0]!;
    expect(chatId).toBe(cid);
    expect(marked.map((m) => m.id).sort()).toEqual([inA.id, inB.id].sort());
    // The sync service also starts the disappearing clocks; the hook does not do it twice.
    expect(s.markDisplayed).not.toHaveBeenCalled();

    await rerender({});
    await result.current.reload();
    expect(s.markMessagesRead).toHaveBeenCalledTimes(1);
  });

  it("without the sync service it still starts the disappearing clock (older wiring)", async () => {
    const s = services({ withSync: false });
    const cid = uid("chat");
    const m = row(cid);
    await s.messageStore.insert(m);
    await renderHook(() => useConversationMessages(cid));
    await waitFor(() => expect(s.markDisplayed).toHaveBeenCalledWith([m.id]));
  });
});
