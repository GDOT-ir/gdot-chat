import React from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react-native";

import ChatRoomScreen from "@/app/ChatRoom";
import { ChatMessageRow } from "@/components/chat/chat-message-row";
import { ReadReceiptsCard } from "@/components/privacy/read-receipts-card";
import type { Message } from "@/lib/chat/types";
import { READ_RECEIPTS_TOGGLE_ID, useSettingsStore } from "@/stores/settings-store";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

const expoRouter = jest.requireMock("expo-router") as {
  useLocalSearchParams: jest.Mock;
  useRouter: () => { push: jest.Mock; back: jest.Mock };
};

const noop = () => undefined;

function makeMsg(overrides: Partial<Message>): Message {
  return {
    id: randomId("m"),
    chatId: randomId("c"),
    sender: "me",
    isMine: true,
    time: "12:34",
    kind: "text" as const,
    text: "hello",
    ...overrides,
  };
}

beforeEach(() => {
  useSettingsStore.getState().resetTogglesToDefaults();
});

describe("Rich delivery / seen ticks on text and media bubbles (N4-14)", () => {
  it.each(["text", "image", "voice", "video", "file"] as const)(
    "renders read double-tick and Mesh badge on outgoing %s bubble",
    async (kind) => {
      const msg = makeMsg({
        kind,
        text: kind === "text" ? "hello" : undefined,
        attachmentId: kind === "text" ? undefined : randomId("att"),
        fileName: kind === "file" || kind === "image" ? "demo.bin" : undefined,
        transferState: kind === "text" ? undefined : "ready",
        deliveryStatus: "read",
        deliveryTransport: "mesh",
      });
      await render(
        <ChatMessageRow
          item={msg}
          currentUserId="me"
          isActive={false}
          onLongPress={noop}
          onReactionPress={noop}
          onActivatePlayback={noop}
          onDeactivatePlayback={noop}
          onDownloadMedia={noop}
        />,
      );
      expect(screen.getByTestId("delivery-tick-read")).toBeTruthy();
      expect(screen.getByTestId("mesh-delivery-badge-" + msg.id)).toBeTruthy();
    },
  );

  it("renders pending clock and failed marker distinctly", async () => {
    const pending = makeMsg({ kind: "image", attachmentId: randomId("att"), deliveryStatus: "uploading", time: "10:00" });
    const failed = makeMsg({ kind: "file", attachmentId: randomId("att"), fileName: "a.pdf", deliveryStatus: "failed", time: "10:01" });
    await render(
      <>
        <ChatMessageRow item={pending} currentUserId="me" isActive={false} onLongPress={noop} onReactionPress={noop} onActivatePlayback={noop} onDeactivatePlayback={noop} onDownloadMedia={noop} />
        <ChatMessageRow item={failed} currentUserId="me" isActive={false} onLongPress={noop} onReactionPress={noop} onActivatePlayback={noop} onDeactivatePlayback={noop} onDownloadMedia={noop} />
      </>,
    );
    expect(within(screen.getByTestId("delivery-status-slot-" + pending.id)).getByText("◷")).toBeTruthy();
    expect(screen.getByTestId("delivery-tick-failed")).toBeTruthy();
  });

  it("hides seen highlight when showReadReceipts is false (mutual privacy)", async () => {
    const msg = makeMsg({ kind: "text" as const, deliveryStatus: "read", time: "11:11" });
    await render(
      <ChatMessageRow
        item={msg}
        currentUserId="me"
        isActive={false}
        showReadReceipts={false}
        onLongPress={noop}
        onReactionPress={noop}
        onActivatePlayback={noop}
        onDeactivatePlayback={noop}
        onDownloadMedia={noop}
      />,
    );
    expect(screen.queryByTestId("delivery-tick-read")).toBeNull();
    expect(within(screen.getByTestId("delivery-status-slot-" + msg.id)).getByText("✓✓")).toBeTruthy();
  });
});

describe("ReadReceiptsCard in Settings (N4-14)", () => {
  it("defaults on and toggles READ_RECEIPTS_TOGGLE_ID in settings store", async () => {
    await render(<ReadReceiptsCard />);
    const sw = screen.getByTestId("settings-read-receipts-switch");
    expect(sw.props.value).toBe(true);
    expect(useSettingsStore.getState().getToggle(READ_RECEIPTS_TOGGLE_ID)).toBe(true);

    await fireEvent(sw, "valueChange", false);
    expect(useSettingsStore.getState().getToggle(READ_RECEIPTS_TOGGLE_ID)).toBe(false);
    expect(screen.getByTestId("settings-read-receipts-subtitle").props.children).toContain("Off.");

    await fireEvent(sw, "valueChange", true);
    expect(useSettingsStore.getState().getToggle(READ_RECEIPTS_TOGGLE_ID)).toBe(true);
  });
});

describe("ChatRoom 1:1 read receipt sending (N4-14)", () => {
  it("sends 1:1 read receipts when viewing unread incoming messages and toggle is on", async () => {
    const chatId = randomId("chat");
    const peerId = randomId("peer");
    const peerDev = randomId("dev");
    const incomingClientId = randomId("client");
    expoRouter.useLocalSearchParams.mockReturnValue({ id: chatId, name: "Peer" });
    const sendDirectReadReceipts = jest.fn(async () => true);
    const services = mockAppServices();
    services.conversationStore.getById = jest.fn(async () => ({
      id: chatId,
      peerUserId: peerId,
      peerUsername: "Peer",
      peerDeviceId: peerDev,
      lastMessagePreview: "hey",
      lastMessageAt: 1000,
      unreadCount: 1,
    }));
    services.messageStore.listByConversation = jest.fn(async () => [
      {
        id: randomId("m"),
        clientId: incomingClientId,
        conversationId: chatId,
        direction: "incoming" as const,
        kind: "text" as const,
        plaintext: "hey there",
        status: "delivered" as const,
        senderDeviceId: peerDev,
        senderUserId: peerId,
        createdAt: 1000,
      },
    ]);
    services.syncService.sendDirectReadReceipts = sendDirectReadReceipts;

    await renderWithServices(<ChatRoomScreen />, services);
    await waitFor(() =>
      expect(sendDirectReadReceipts).toHaveBeenCalledWith(chatId, [incomingClientId]),
    );
  });

  it("does not send 1:1 read receipts when disabled in Settings", async () => {
    useSettingsStore.getState().setToggle(READ_RECEIPTS_TOGGLE_ID, false);
    const chatId = randomId("chat");
    const peerId = randomId("peer");
    const peerDev = randomId("dev");
    expoRouter.useLocalSearchParams.mockReturnValue({ id: chatId, name: "Peer" });
    const sendDirectReadReceipts = jest.fn(async () => true);
    const services = mockAppServices();
    services.conversationStore.getById = jest.fn(async () => ({
      id: chatId,
      peerUserId: peerId,
      peerUsername: "Peer",
      peerDeviceId: peerDev,
      lastMessagePreview: "hey",
      lastMessageAt: 1000,
      unreadCount: 1,
    }));
    services.messageStore.listByConversation = jest.fn(async () => [
      {
        id: randomId("m"),
        clientId: randomId("client"),
        conversationId: chatId,
        direction: "incoming" as const,
        kind: "text" as const,
        plaintext: "hey there",
        status: "delivered" as const,
        senderDeviceId: peerDev,
        senderUserId: peerId,
        createdAt: 1000,
      },
    ]);
    services.syncService.sendDirectReadReceipts = sendDirectReadReceipts;

    await renderWithServices(<ChatRoomScreen />, services);
    await waitFor(() => expect(screen.getByText("hey there")).toBeTruthy());
    expect(sendDirectReadReceipts).not.toHaveBeenCalled();
  });

  it("never sends 1:1 read receipts in request mode", async () => {
    const uid = randomId("uid");
    const dev = randomId("dev");
    expoRouter.useLocalSearchParams.mockReturnValue({
      id: "",
      name: "stranger",
      requestSenderKey: "user:" + uid.toLowerCase(),
      requestUsername: "stranger",
      requestUserId: uid,
      requestDeviceId: dev,
    });
    const sendDirectReadReceipts = jest.fn(async () => true);
    const services = mockAppServices();
    services.syncService.sendDirectReadReceipts = sendDirectReadReceipts;
    services.syncService.listMessageRequests = jest.fn(async () => [
      {
        id: randomId("q"),
        serverEnvelopeId: randomId("e"),
        senderUserId: uid,
        senderDeviceId: dev,
        senderUsername: "stranger",
        kind: "message_request" as const,
        messageType: 3,
        ciphertext: new Uint8Array([1]),
        errorClass: "message_request",
        errorName: "unknown_sender",
        createdAt: 1000,
        status: "pending" as const,
        updatedAt: 1000,
      },
    ]);

    await renderWithServices(<ChatRoomScreen />, services);
    await waitFor(() => expect(screen.getByTestId("chat-request-accept-button")).toBeTruthy());
    expect(sendDirectReadReceipts).not.toHaveBeenCalled();
  });
});
