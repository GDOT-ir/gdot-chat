/**
 * GC-15 photo and file bubbles (shared by 1:1 and group rows): preview first, progress while it
 * moves, the full photo (decrypted in memory) once it is here and a fullscreen viewer on tap;
 * files show name + size and open through the share sheet inside the app-lock exemption.
 * Incoming items not downloaded yet offer a download. Each test builds its own rows.
 */
import React from "react";
import { act, fireEvent, screen, waitFor } from "@testing-library/react-native";

import { ChatMessageRow } from "@/components/chat/chat-message-row";
import { SHARE_LOCK_EXEMPTION_MS, SHARE_UNAVAILABLE_TEXT } from "@/components/file-message-bubble";
import { imageBubbleSize } from "@/components/image-message-bubble";
import { ATTACHMENT_ROW_POLL_MS } from "@/hooks/use-attachment-row";
import type { LocalAttachment } from "@/lib/db/types";
import type { Message } from "@/lib/chat/types";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

jest.mock("@/lib/session/external-activity-lock-exemption", () => ({
  withExternalActivityLockExemption: jest.fn(async (fn: () => unknown) => fn()),
}));
const exemption = jest.requireMock("@/lib/session/external-activity-lock-exemption") as { withExternalActivityLockExemption: jest.Mock };
const sharing = jest.requireMock("expo-sharing") as { isAvailableAsync: jest.Mock; shareAsync: jest.Mock };

function attachment(over: Partial<LocalAttachment>): LocalAttachment {
  return {
    attachmentId: randomId("att"),
    messageId: randomId("msg"),
    kind: "image",
    mimeType: "image/jpeg",
    plainSizeBytes: 4_400_000,
    chunkSize: 1000,
    chunkCount: 10,
    mediaKey: new Uint8Array(32),
    noncePrefix: new Uint8Array(8),
    localUri: `file:///gdot-media/${randomId("f")}.genc`,
    atRestEncrypted: true,
    transferState: "available",
    uploadedChunks: [],
    downloadedChunks: [],
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

function rig(rows: LocalAttachment[]) {
  const byId = new Map(rows.map((r) => [r.attachmentId, r]));
  const services = mockAppServices({
    attachmentStore: { get: jest.fn(async (id: string) => byId.get(id) ?? null) } as never,
    mediaVault: {
      readPlaintext: jest.fn(async () => new Uint8Array([0xff, 0xd8, 0xff, 0xd9])),
      materializeForShare: jest.fn(async (r: LocalAttachment) => `file:///cache/gdot-media-tmp/${r.attachmentId}/${r.fileName}`),
    } as never,
  });
  return { services, byId };
}

async function renderRow(item: Message, services: ReturnType<typeof mockAppServices>, onDownloadMedia = jest.fn(), onMediaError = jest.fn()) {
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
      onMediaError={onMediaError}
    />,
    services,
  );
  return { onDownloadMedia, onMediaError };
}

const msg = (row: LocalAttachment, over: Partial<Message> = {}): Message => ({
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
  width: row.width,
  height: row.height,
  ...over,
});

describe("image bubble", () => {
  it("shows the preview, then the decrypted photo; tap opens the fullscreen viewer; close hides it", async () => {
    const row = attachment({ thumbnail: new Uint8Array([1, 2, 3]), fileName: "IMG_1.jpg", width: 4000, height: 3000 });
    const r = rig([row]);
    let releaseBytes: () => void = () => undefined;
    (r.services.mediaVault.readPlaintext as jest.Mock).mockImplementationOnce(() => new Promise((res) => { releaseBytes = () => res(new Uint8Array([0xff, 0xd8, 0xff, 0xd9])); }));
    await renderRow(msg(row), r.services);
    expect(screen.getByTestId(`image-bubble-thumb-${row.messageId}`)).toBeTruthy();
    releaseBytes();
    const full = await screen.findByTestId(`image-bubble-full-${row.messageId}`);
    const fullUri = Array.isArray(full.props.source) ? full.props.source[0]?.uri : full.props.source?.uri;
    expect(fullUri).toMatch(/^data:image\/jpeg;base64,/);
    expect(full.props.cachePolicy).toBe("memory");
    expect(r.services.mediaVault.readPlaintext).toHaveBeenCalledWith(expect.objectContaining({ attachmentId: row.attachmentId }));
    await fireEvent.press(screen.getByTestId(`image-bubble-${row.messageId}`));
    const viewerImg = await screen.findByTestId(`image-viewer-${row.messageId}-image`);
    expect(viewerImg).toBeTruthy();
    expect(viewerImg.props.cachePolicy).toBe("memory");
    await fireEvent.press(screen.getByTestId(`image-viewer-${row.messageId}-close`));
    await waitFor(() => expect(screen.queryByTestId(`image-viewer-${row.messageId}-image`)).toBeNull());
  });

  it("incoming, not downloaded: blurred preview + download; tap asks for the download", async () => {
    const row = attachment({ thumbnail: new Uint8Array([4, 5]), transferState: "pending", atRestEncrypted: false, localUri: undefined });
    const r = rig([row]);
    const { onDownloadMedia } = await renderRow(msg(row), r.services);
    expect(await screen.findByTestId(`image-bubble-download-${row.messageId}`)).toBeTruthy();
    await fireEvent.press(screen.getByTestId(`image-bubble-${row.messageId}`));
    expect(onDownloadMedia).toHaveBeenCalledWith(row.attachmentId);
    expect(r.services.mediaVault.readPlaintext).not.toHaveBeenCalled();
  });

  it("downloading: progress, refreshed from the attachment row until it is here", async () => {
    const row = attachment({ transferState: "downloading", downloadedChunks: [0, 1, 2], atRestEncrypted: false, localUri: undefined });
    const r = rig([row]);
    await renderRow(msg(row), r.services);
    expect(await screen.findByTestId(`image-bubble-progress-${row.messageId}`)).toBeTruthy();
    r.byId.set(row.attachmentId, { ...row, transferState: "available", atRestEncrypted: true, localUri: "file:///gdot-media/x.genc" });
    await act(async () => {
      jest.advanceTimersByTime(ATTACHMENT_ROW_POLL_MS + 10);
    });
    expect(await screen.findByTestId(`image-bubble-full-${row.messageId}`)).toBeTruthy();
    expect(screen.queryByTestId(`image-bubble-progress-${row.messageId}`)).toBeNull();
  });

  it("bubble size follows the photo's shape within the limits", () => {
    expect(imageBubbleSize(4000, 3000)).toEqual({ width: 240, height: 180 });
    expect(imageBubbleSize(1000, 4000).height).toBe(300);
    expect(imageBubbleSize(undefined, undefined).width).toBe(240);
  });
});

describe("file bubble", () => {
  it("shows the original name and size; tap opens the share sheet inside the lock exemption", async () => {
    const row = attachment({ kind: "file", mimeType: "application/pdf", fileName: "Quarterly report.pdf", plainSizeBytes: 4_400_000 });
    const r = rig([row]);
    await renderRow(msg(row), r.services);
    expect(screen.getByText("Quarterly report.pdf")).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId(`file-bubble-meta-${row.messageId}`).props.children).toBe("4.2 MB · Tap to open"));
    exemption.withExternalActivityLockExemption.mockClear();
    await act(async () => {
      await fireEvent.press(screen.getByTestId(`file-bubble-${row.messageId}`));
    });
    await waitFor(() => expect(sharing.shareAsync).toHaveBeenCalledTimes(1));
    expect(sharing.shareAsync).toHaveBeenCalledWith(`file:///cache/gdot-media-tmp/${row.attachmentId}/Quarterly report.pdf`, expect.objectContaining({ mimeType: "application/pdf" }));
    expect(exemption.withExternalActivityLockExemption).toHaveBeenCalledTimes(1);
    expect(exemption.withExternalActivityLockExemption.mock.calls[0]![1]).toEqual({ maxMs: SHARE_LOCK_EXEMPTION_MS });
  });

  it("incoming, not downloaded: tap downloads (no share sheet)", async () => {
    const row = attachment({ kind: "file", mimeType: "application/zip", fileName: "a.zip", transferState: "pending", atRestEncrypted: false, localUri: undefined });
    const r = rig([row]);
    const { onDownloadMedia } = await renderRow(msg(row), r.services);
    await waitFor(() => expect(screen.getByTestId(`file-bubble-meta-${row.messageId}`).props.children).toContain("Tap to download"));
    await fireEvent.press(screen.getByTestId(`file-bubble-${row.messageId}`));
    expect(onDownloadMedia).toHaveBeenCalledWith(row.attachmentId);
    expect(sharing.shareAsync).not.toHaveBeenCalled();
  });

  it("uploading: shows the percentage; the share sheet is not offered yet", async () => {
    const row = attachment({ kind: "file", fileName: "big.mov", transferState: "uploading", uploadedChunks: [0, 1, 2, 3, 4], atRestEncrypted: false });
    const r = rig([row]);
    await renderRow(msg(row, { sender: "me", isMine: true }), r.services);
    await waitFor(() => expect(screen.getByTestId(`file-bubble-meta-${row.messageId}`).props.children).toContain("Uploading… 50%"));
    await fireEvent.press(screen.getByTestId(`file-bubble-${row.messageId}`));
    expect(r.services.mediaVault.materializeForShare).not.toHaveBeenCalled();
  });

  it("no share sheet on this device → a message, nothing decrypted", async () => {
    const row = attachment({ kind: "file", fileName: "n.txt", mimeType: "text/plain" });
    const r = rig([row]);
    sharing.isAvailableAsync.mockResolvedValueOnce(false);
    const { onMediaError } = await renderRow(msg(row), r.services);
    await waitFor(() => expect(screen.getByTestId(`file-bubble-meta-${row.messageId}`).props.children).toContain("Tap to open"));
    await act(async () => {
      await fireEvent.press(screen.getByTestId(`file-bubble-${row.messageId}`));
    });
    await waitFor(() => expect(onMediaError).toHaveBeenCalledWith(SHARE_UNAVAILABLE_TEXT));
    expect(r.services.mediaVault.materializeForShare).not.toHaveBeenCalled();
  });
});
