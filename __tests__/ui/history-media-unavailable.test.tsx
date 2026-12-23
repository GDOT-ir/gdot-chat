/**
 * Round 1b follow-up — media copied by a chat-history transfer that is gone for good (the old
 * phone never downloaded it and the server copy expired or was deleted) is shown as
 * "No longer available" instead of a download button, for photos, files, voice and video, incoming
 * or sent by us, in 1:1 and group rows alike. Each test builds its own rows.
 */
import React from "react";
import { fireEvent, screen } from "@testing-library/react-native";

import { ChatMessageRow } from "@/components/chat/chat-message-row";
import type { LocalAttachment } from "@/lib/db/types";
import type { Message } from "@/lib/chat/types";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

function attachment(over: Partial<LocalAttachment>): LocalAttachment {
  return {
    attachmentId: randomId("att"),
    messageId: randomId("msg"),
    kind: "image",
    mimeType: "image/jpeg",
    plainSizeBytes: 44_000,
    chunkSize: 1000,
    chunkCount: 10,
    mediaKey: new Uint8Array(32),
    noncePrefix: new Uint8Array(8),
    transferState: "unavailable",
    uploadedChunks: [],
    downloadedChunks: [],
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

function rig(rows: LocalAttachment[]) {
  const byId = new Map(rows.map((r) => [r.attachmentId, r]));
  return mockAppServices({
    attachmentStore: { get: jest.fn(async (id: string) => byId.get(id) ?? null) } as never,
    mediaVault: { readPlaintext: jest.fn(async () => new Uint8Array([0xff, 0xd8])), materializeForShare: jest.fn() } as never,
  });
}

const msg = (row: LocalAttachment, over: Partial<Message> = {}): Message =>
  ({
    id: row.messageId,
    chatId: randomId("c"),
    sender: "peer",
    time: "12:00",
    kind: row.kind,
    attachmentId: row.attachmentId,
    transferState: row.transferState,
    fileName: row.fileName,
    sizeBytes: row.plainSizeBytes,
    mimeType: row.mimeType,
    thumbnail: row.thumbnail,
    ...over,
  }) as Message;

async function renderRow(item: Message, services: ReturnType<typeof mockAppServices>) {
  const onDownloadMedia = jest.fn();
  await renderWithServices(
    <ChatMessageRow
      item={item}
      currentUserId={randomId("u")}
      isActive={false}
      onLongPress={jest.fn()}
      onReactionPress={jest.fn()}
      onActivatePlayback={jest.fn()}
      onDeactivatePlayback={jest.fn()}
      onDownloadMedia={onDownloadMedia}
      onMediaError={jest.fn()}
    />,
    services,
  );
  return onDownloadMedia;
}

describe.each([
  { chat: "1:1", group: {} },
  { chat: "group", group: { senderName: "Bob" } },
])("media no longer available — $chat row", ({ group }) => {
  it.each(["peer", "me"] as const)("photo (%s): says 'No longer available', no download on tap, nothing decrypted", async (sender) => {
    const row = attachment({ kind: "image", thumbnail: new Uint8Array([4, 5]) });
    const services = rig([row]);
    const onDownload = await renderRow(msg(row, { sender, ...(group as Partial<Message>) }), services);
    expect(await screen.findByTestId("image-bubble-unavailable-" + row.messageId)).toBeTruthy();
    expect(screen.getByText("No longer available")).toBeTruthy();
    expect(screen.queryByTestId("image-bubble-download-" + row.messageId)).toBeNull();
    await fireEvent.press(screen.getByTestId("image-bubble-" + row.messageId));
    expect(onDownload).not.toHaveBeenCalled();
    expect(services.mediaVault.readPlaintext).not.toHaveBeenCalled();
  });

  it("file: says 'No longer available', tap does not download or open", async () => {
    const row = attachment({ kind: "file", mimeType: "application/pdf", fileName: "report.pdf" });
    const onDownload = await renderRow(msg(row, group as Partial<Message>), rig([row]));
    expect(await screen.findByText(/No longer available/)).toBeTruthy();
    expect(screen.getByTestId("file-bubble-" + row.messageId).props.accessibilityLabel).toMatch(/No longer available$/);
    await fireEvent.press(screen.getByTestId("file-bubble-" + row.messageId));
    expect(onDownload).not.toHaveBeenCalled();
  });

  it.each(["voice", "video"] as const)("%s: says 'No longer available', tapping does not try to download", async (kind) => {
    const row = attachment({ kind, mimeType: kind === "voice" ? "audio/mp4" : "video/mp4" });
    const onDownload = await renderRow(msg(row, group as Partial<Message>), rig([row]));
    const card = await screen.findByTestId("media-transfer-" + row.messageId);
    expect(screen.getByText("No longer available")).toBeTruthy();
    expect(screen.queryByText(/tap to download|retry/i)).toBeNull();
    await fireEvent.press(card);
    expect(onDownload).not.toHaveBeenCalled();
  });
});
