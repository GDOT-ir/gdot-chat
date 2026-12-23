/**
 * Phase 3 round 1 — the chat screens with own-device sync, 1:1 (ChatRoom) and group (GroupRoom)
 * side by side (parity):
 *  - opening the chat marks the shown incoming messages read via the sync service (which tells our
 *    other devices and starts disappearing clocks);
 *  - a message WE sent from another device is listed with the chat;
 *  - a voice note WE sent from another device that is still downloading shows the download card,
 *    not a broken player.
 * Mocked services, fresh ids per test.
 */
import React from "react";
import { screen, waitFor } from "@testing-library/react-native";

import ChatRoomScreen from "@/app/ChatRoom";
import GroupRoomScreen from "@/app/GroupRoom";
import type { LocalAttachment, LocalMessage } from "@/lib/db/types";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

const expoRouter = jest.requireMock("expo-router") as { useLocalSearchParams: jest.Mock };

function fixture(isGroup: boolean) {
  const chatId = randomId(isGroup ? "gid" : "cid");
  const me = randomId("me");
  const peer = randomId("peer");
  const incoming: LocalMessage = {
    id: randomId("in"),
    clientId: randomId("c"),
    conversationId: chatId,
    direction: "incoming",
    kind: "text",
    plaintext: "from-peer-" + randomId("t"),
    status: "delivered",
    senderDeviceId: randomId("pd"),
    senderUserId: peer,
    createdAt: Date.now() - 3000,
  };
  const ownText: LocalMessage = {
    id: randomId("own"),
    clientId: randomId("c"),
    conversationId: chatId,
    direction: "outgoing",
    kind: "text",
    plaintext: "sent-on-tablet-" + randomId("t"),
    status: "sent",
    senderDeviceId: randomId("myOtherDevice"),
    senderUserId: me,
    createdAt: Date.now() - 2000,
  };
  const attachmentId = randomId("att");
  const ownVoice: LocalMessage = {
    id: randomId("voice"),
    clientId: randomId("c"),
    conversationId: chatId,
    direction: "outgoing",
    kind: "voice",
    plaintext: "",
    status: "sent",
    senderDeviceId: ownText.senderDeviceId,
    senderUserId: me,
    createdAt: Date.now() - 1000,
    attachmentId,
  };
  const attachment = {
    attachmentId,
    messageId: ownVoice.id,
    kind: "voice",
    mimeType: "audio/mp4",
    plainSizeBytes: 1000,
    chunkSize: 1000,
    chunkCount: 1,
    mediaKey: new Uint8Array(32),
    noncePrefix: new Uint8Array(8),
    transferState: "downloading",
    localUri: "file:///gdot-media/" + attachmentId + ".genc",
    atRestEncrypted: false,
    uploadedChunks: [],
    downloadedChunks: [],
    createdAt: 1,
    updatedAt: 1,
  } as LocalAttachment;
  const markMessagesRead = jest.fn(async (_c: string, m: readonly LocalMessage[]) => m.length);
  const services = mockAppServices({
    draftStore: { get: jest.fn(async () => ""), set: jest.fn(async () => undefined), clear: jest.fn(async () => undefined) } as never,
    messageStore: {
      listByConversation: jest.fn(async () => [incoming, ownText, ownVoice]),
      getById: jest.fn(async () => null),
    } as never,
    conversationStore: {
      getById: jest.fn(async () => ({ id: chatId, peerUserId: peer, peerDeviceId: randomId("dev"), peerUsername: "peer" })),
    } as never,
    attachmentStore: { get: jest.fn(async (id: string) => (id === attachmentId ? attachment : null)) } as never,
    syncService: {
      sendOutgoing: jest.fn(),
      sendOutgoingMedia: jest.fn(),
      sendGroupOutgoing: jest.fn(),
      sendGroupOutgoingMedia: jest.fn(),
      sendReaction: jest.fn(),
      getGroupReceiptAggregate: jest.fn(async () => null),
      markGroupMessagesRead: jest.fn(async () => undefined),
      setReactionAppliedHandler: jest.fn(),
      retryIdentityQuarantine: jest.fn(),
      markMessagesRead,
    } as never,
    signalService: {
      getIdentityTrust: jest.fn(async () => ({ keyChanged: false })),
      acceptNewIdentityKey: jest.fn(),
      getSafetyNumber: jest.fn(async () => "12345678901234567890"),
    } as never,
    identityStore: { getLocalIdentity: jest.fn(async () => ({ userId: me, deviceId: randomId("d") })) } as never,
    groupStore: {
      getGroup: jest.fn(async () => ({ id: chatId })),
      touchPreview: jest.fn(),
      listMembers: jest.fn(async () => [{ userId: peer, username: "peer-name", role: "member" }]),
    } as never,
  });
  return { chatId, incoming, ownText, ownVoice, services, markMessagesRead };
}

describe.each([
  ["1:1 (ChatRoom)", false],
  ["group (GroupRoom)", true],
])("%s with own-device sync", (_label, isGroup) => {
  it("marks only shown incoming messages read; lists our synced messages; synced voice shows the download card", async () => {
    const f = fixture(isGroup);
    expoRouter.useLocalSearchParams.mockReturnValue({ id: f.chatId, name: "Room" });
    await renderWithServices(isGroup ? <GroupRoomScreen /> : <ChatRoomScreen />, f.services);

    await waitFor(() => expect(screen.getByText(f.ownText.plaintext)).toBeTruthy());
    expect(screen.getByText(f.incoming.plaintext)).toBeTruthy();

    await waitFor(() => expect(f.markMessagesRead).toHaveBeenCalled());
    const ids = f.markMessagesRead.mock.calls.flatMap(([, m]) => m.map((x) => x.id));
    expect(ids).toEqual([f.incoming.id]);

    // Synced own voice note still downloading: the transfer card, not a player.
    await waitFor(() => expect(screen.getByTestId("media-transfer-" + f.ownVoice.id)).toBeTruthy());
    expect(screen.getByText("Downloading…")).toBeTruthy();
  });
});
