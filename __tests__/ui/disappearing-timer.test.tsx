/**
 * Phase 2 round 6 UI: the disappearing-messages chip and sheet (1:1 and group, same component),
 * the admin-only rule in groups, the system line, and the chat list dropping expired rows.
 * Uses the real DisappearingService over in-memory stores; every test builds its own ids.
 */
import React from "react";
import { act, fireEvent, renderHook, screen, waitFor } from "@testing-library/react-native";

import { ChatMessageRow } from "@/components/chat/chat-message-row";
import { DisappearingTimerBar } from "@/components/chat/disappearing-timer";
import { useConversationMessages } from "@/hooks/use-conversation-messages";
import { MemoryGroupStore } from "@/lib/db/group-store";
import type { LocalMessage } from "@/lib/db/types";
import { AppServicesProvider } from "@/lib/services/app-services-context";
import { DisappearingService } from "@/lib/session/disappearing/disappearing-service";
import { MemoryDisappearingStore } from "@/lib/session/disappearing/disappearing-store";
import {
  MemoryAttachmentStore,
  MemoryConversationStore,
  MemoryMessageStore,
  MemoryReactionStore,
} from "@/lib/test/memory-stores";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

const DAY = 86400;
const HOUR = 3600;

async function rig(opts: { myRole?: "admin" | "member" } = {}) {
  const now = Date.now();
  const me = { userId: randomId("me"), deviceId: randomId("dev") };
  const messages = new MemoryMessageStore();
  const conversations = new MemoryConversationStore();
  const groups = new MemoryGroupStore();
  const store = new MemoryDisappearingStore();
  const chatId = randomId("chat");
  const peerUserId = randomId("peer");
  await conversations.upsert({
    id: chatId,
    peerUserId,
    peerUsername: "peer",
    peerDeviceId: randomId("pdev"),
    lastMessagePreview: "",
    lastMessageAt: 0,
    unreadCount: 0,
  });
  const groupId = randomId("group");
  const myRole = opts.myRole ?? "admin";
  const creator = myRole === "admin" ? me.userId : randomId("admin");
  await groups.upsertGroup({
    id: groupId,
    encryptedMetadata: null,
    createdByUserId: creator,
    createdAt: now,
    myRole,
    lastMessagePreview: "",
    lastMessageAt: 0,
    unreadCount: 0,
  });
  await groups.upsertMember({ groupId, userId: me.userId, username: "me", role: myRole, joinedAt: now, leftAt: null });
  const sentDirect: string[] = [];
  const sentGroup: string[] = [];
  const disappearing = new DisappearingService({
    store,
    messageStore: messages,
    reactionStore: new MemoryReactionStore(),
    attachmentStore: new MemoryAttachmentStore(),
    conversationStore: conversations,
    groupStore: groups,
    localIdentity: async () => me,
    sendDirect: async (_c, p) => void sentDirect.push(p),
    sendGroup: async (_g, p) => void sentGroup.push(p),
    displayName: async () => null,
    setTimer: () => 0,
    clearTimer: () => undefined,
  });
  const services = mockAppServices({ disappearing, messageStore: messages } as never);
  return { disappearing, store, messages, chatId, groupId, sentDirect, sentGroup, services, me };
}

describe("Disappearing messages chip and sheet", () => {
  it("1:1: shows Off, the sheet explains the limits, choosing 1 day sets it and the chip follows", async () => {
    const r = await rig();
    await renderWithServices(<DisappearingTimerBar conversationId={r.chatId} isGroup={false} testIDPrefix="chat" />, r.services);
    await waitFor(() => expect(screen.getByText("⏱ Off")).toBeTruthy());
    await fireEvent.press(screen.getByTestId("chat-timer-chip"));
    expect(screen.getByTestId("chat-timer-sheet")).toBeTruthy();
    expect(screen.getByText(/does not stop the people you talk to/)).toBeTruthy();
    expect(screen.queryByTestId("chat-timer-admin-only")).toBeNull();
    await act(async () => {
      await fireEvent.press(screen.getByTestId(`chat-timer-option-${DAY}`));
    });
    await waitFor(() => expect(screen.getByText(/Disappearing messages$/)).toBeTruthy());
    expect((await r.disappearing.getTimer(r.chatId))?.ttlSec).toBe(DAY);
    expect(r.sentDirect).toHaveLength(1);
    expect(screen.queryByTestId("chat-timer-sheet")).toBeNull();
  });

  it("group admin: same sheet, change goes to the group", async () => {
    const r = await rig({ myRole: "admin" });
    await renderWithServices(<DisappearingTimerBar conversationId={r.groupId} isGroup testIDPrefix="group" />, r.services);
    await waitFor(() => expect(screen.getByText("⏱ Off")).toBeTruthy());
    await fireEvent.press(screen.getByTestId("group-timer-chip"));
    await waitFor(() => expect(screen.queryByTestId("group-timer-admin-only")).toBeNull());
    await act(async () => {
      await fireEvent.press(screen.getByTestId(`group-timer-option-${HOUR}`));
    });
    await waitFor(async () => expect((await r.disappearing.getTimer(r.groupId))?.ttlSec).toBe(HOUR));
    expect(r.sentGroup).toHaveLength(1);
  });

  it("group member (not admin): read-only, pressing an option changes nothing", async () => {
    const r = await rig({ myRole: "member" });
    await renderWithServices(<DisappearingTimerBar conversationId={r.groupId} isGroup testIDPrefix="group" />, r.services);
    await fireEvent.press(await screen.findByTestId("group-timer-chip"));
    expect(await screen.findByTestId("group-timer-admin-only")).toBeTruthy();
    const option = screen.getByTestId(`group-timer-option-${DAY}`);
    expect(option.props.accessibilityState).toMatchObject({ disabled: true });
    await act(async () => {
      await fireEvent.press(option);
    });
    expect(await r.disappearing.getTimer(r.groupId)).toBeNull();
    expect(r.sentGroup).toHaveLength(0);
  });

  it("a change made elsewhere (another device / the contact) updates the chip without reopening", async () => {
    const r = await rig();
    await renderWithServices(<DisappearingTimerBar conversationId={r.chatId} isGroup={false} testIDPrefix="chat" />, r.services);
    await waitFor(() => expect(screen.getByText("⏱ Off")).toBeTruthy());
    await act(async () => {
      await r.disappearing.setConversationTimer(r.chatId, 7 * DAY);
    });
    await waitFor(() => expect(screen.queryByText("⏱ Off")).toBeNull());
    expect(screen.getByTestId("chat-timer-chip").props.accessibilityLabel).toMatch(/Disappearing messages: /);
  });

  it("renders without the service (older builds / locked) as nothing", async () => {
    await renderWithServices(
      <DisappearingTimerBar conversationId={randomId("c")} isGroup={false} testIDPrefix="chat" />,
      mockAppServices({ disappearing: undefined } as never),
    );
    expect(screen.queryByTestId("chat-timer-chip")).toBeNull();
  });
});

describe("System line", () => {
  it("renders a centered system line instead of a bubble", async () => {
    const id = randomId("sys");
    const text = `You set messages to disappear after 1 day ${randomId("t")}`;
    await renderWithServices(
      <ChatMessageRow
        item={{ id, chatId: randomId("c"), sender: "system", time: "12:00", kind: "text", text, system: true } as never}
        currentUserId={randomId("u")}
        isActive={false}
        onLongPress={jest.fn()}
        onReactionPress={jest.fn()}
        onActivatePlayback={jest.fn()}
        onDeactivatePlayback={jest.fn()}
        onDownloadMedia={jest.fn()}
      />,
    );
    expect(screen.getByTestId(`system-line-${id}`)).toBeTruthy();
    expect(screen.getByText(text)).toBeTruthy();
  });
});

describe("Chat list and expiry", () => {
  function msg(conversationId: string, direction: "incoming" | "outgoing", at: number): LocalMessage {
    return {
      id: randomId("m"),
      clientId: randomId("cl"),
      conversationId,
      direction,
      kind: "text",
      plaintext: randomId("text"),
      status: direction === "incoming" ? "delivered" : "sent",
      senderDeviceId: randomId("d"),
      createdAt: at,
    } as LocalMessage;
  }

  it("marks incoming messages on screen as seen once, and drops rows the sweep removed", async () => {
    const r = await rig();
    const base = Date.now() - 10_000;
    const keep = msg(r.chatId, "outgoing", base);
    const gone = msg(r.chatId, "incoming", base + 1);
    const other = msg(randomId("other"), "incoming", base + 2);
    for (const m of [keep, gone, other]) await r.messages.insert(m);
    const markDisplayed = jest.spyOn(r.disappearing, "markDisplayed");

    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <AppServicesProvider value={r.services}>{children}</AppServicesProvider>
    );
    const { result } = await renderHook(() => useConversationMessages(r.chatId), { wrapper });
    await waitFor(() => expect(result.current.messages.map((m) => m.id).sort()).toEqual([keep.id, gone.id].sort()));
    await waitFor(() => expect(markDisplayed).toHaveBeenCalledWith([gone.id]));

    // The sweep deletes the row and tells listeners; the open list must drop it without a reload.
    await act(async () => {
      await r.messages.delete(gone.id);
      await r.disappearing.setConversationTimer(r.chatId, HOUR); // any change notification for this chat
    });
    await waitFor(() => expect(result.current.messages.map((m) => m.id)).not.toContain(gone.id));
    expect(result.current.messages.map((m) => m.id)).toContain(keep.id);
    expect(markDisplayed).toHaveBeenCalledTimes(1);
  });
});
