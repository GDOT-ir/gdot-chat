/**
 * GC-15 attachment button, the same in ChatRoom and GroupRoom (parity): menu (Gallery / Camera /
 * File); each OS screen opens inside the app-lock exemption (60–120 s); photos are re-encoded and
 * sent as kind "image" with a .jpg name and a preview; files are sent as kind "file" with their
 * name; a file whose metadata cannot be removed shows a warning first and is only sent ("unchecked")
 * when the user confirms. Each test builds its own ids, services and files.
 */
import React from "react";
import { Alert, type AlertButton } from "react-native";
import { act, fireEvent, screen, waitFor } from "@testing-library/react-native";

import ChatRoomScreen from "@/app/ChatRoom";
import GroupRoomScreen from "@/app/GroupRoom";
import { CAMERA_DENIED_TEXT } from "@/lib/media/attachment-pickers";
import { buildPdf, patternBytes } from "@/lib/test/media-fixtures";
import { UNCLEANABLE_FILE_TITLE } from "@/hooks/use-attachment-sender";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

const mockExempt = { open: 0, calls: [] as { maxMs?: number }[] };
jest.mock("@/lib/session/external-activity-lock-exemption", () => ({
  withExternalActivityLockExemption: jest.fn(async (fn: () => unknown, opts: { maxMs?: number } = {}) => {
    mockExempt.calls.push(opts);
    mockExempt.open++;
    try {
      return await fn();
    } finally {
      mockExempt.open--;
    }
  }),
}));

const mockFiles = new Map<string, Uint8Array>();
const mockDeleted: string[] = [];
jest.mock("@/lib/media/chunk-file", () => {
  const actual = jest.requireActual("@/lib/media/chunk-file");
  return {
    ...actual,
    openExistingFile: jest.fn(async (uri: string) => {
      const b = mockFiles.get(uri);
      if (!b) throw new Error(`missing ${uri}`);
      return new actual.MemoryRandomAccessFile(new Uint8Array(b));
    }),
    deleteLocalFile: jest.fn(async (uri: string) => {
      mockDeleted.push(uri);
    }),
  };
});

jest.mock("@/lib/media/image-processor", () => ({
  nativeImageProcessor: {
    reencode: jest.fn(async () => ({ uri: "file:///cache/manipulated/clean.jpg", width: 2048, height: 1536 })),
    thumbnail: jest.fn(async () => new Uint8Array([0xff, 0xd8, 1, 2, 3])),
  },
}));

const expoRouter = jest.requireMock("expo-router") as { useLocalSearchParams: jest.Mock };
const imagePicker = jest.requireMock("expo-image-picker") as Record<string, jest.Mock>;
const documentPicker = jest.requireMock("expo-document-picker") as Record<string, jest.Mock>;

function services(id: string, isGroup: boolean) {
  const sendOutgoingMedia = jest.fn(async () => undefined);
  const sendGroupOutgoingMedia = jest.fn(async () => undefined);
  const svc = mockAppServices({
    messageStore: { listByConversation: jest.fn(async () => []) } as never,
    conversationStore: {
      getById: jest.fn(async () => (isGroup ? null : { id, peerUserId: randomId("peer"), peerDeviceId: randomId("dev"), peerUsername: "peer" })),
    } as never,
    attachmentStore: { get: jest.fn(async () => null) } as never,
    syncService: {
      sendOutgoing: jest.fn(),
      sendOutgoingMedia,
      sendGroupOutgoing: jest.fn(),
      sendGroupOutgoingMedia,
      sendReaction: jest.fn(),
      getGroupReceiptAggregate: jest.fn(async () => null),
      markGroupMessagesRead: jest.fn(async () => undefined),
      setReactionAppliedHandler: jest.fn(),
      retryIdentityQuarantine: jest.fn(),
    } as never,
    signalService: {
      getIdentityTrust: jest.fn(async () => ({ keyChanged: false })),
      acceptNewIdentityKey: jest.fn(),
      getSafetyNumber: jest.fn(async () => "12345678901234567890"),
    } as never,
    identityStore: { getLocalIdentity: jest.fn(async () => ({ userId: randomId("u"), deviceId: randomId("d") })) } as never,
    groupStore: { getGroup: jest.fn(async () => ({ id })), touchPreview: jest.fn(async () => undefined), listMembers: jest.fn(async () => []) } as never,
  });
  return { svc, sendOutgoingMedia, sendGroupOutgoingMedia };
}

const rooms = [
  { name: "ChatRoom", Screen: ChatRoomScreen, isGroup: false, prefix: "chat", input: "chat-composer-input" },
  { name: "GroupRoom", Screen: GroupRoomScreen, isGroup: true, prefix: "group", input: "group-composer-input" },
] as const;

beforeEach(() => {
  mockExempt.open = 0;
  mockExempt.calls = [];
  mockFiles.clear();
  mockDeleted.length = 0;
});

describe.each(rooms)("$name: attachments", ({ Screen, isGroup, prefix, input }) => {
  async function mount() {
    const id = randomId("room");
    expoRouter.useLocalSearchParams.mockReturnValue({ id, name: "Room" });
    const s = services(id, isGroup);
    await renderWithServices(<Screen />, s.svc);
    await screen.findByTestId(input);
    /** [target id, media input] of the one send, whichever room. */
    const sent = () => {
      const calls = (isGroup ? s.sendGroupOutgoingMedia : s.sendOutgoingMedia).mock.calls as unknown[][];
      return calls.map((c) => ({ target: c[0] as string, input: c[1] as Record<string, unknown> }));
    };
    return { ...s, id, sent };
  }

  async function choose(source: "gallery" | "camera" | "file") {
    await fireEvent.press(screen.getByTestId(`${prefix}-composer-attach`));
    const option = await screen.findByTestId(`${prefix}-attach-${source}`);
    await act(async () => {
      await fireEvent.press(option);
    });
  }

  it("the menu offers Gallery, Camera and File; Cancel closes it without opening anything", async () => {
    await mount();
    await fireEvent.press(screen.getByTestId(`${prefix}-composer-attach`));
    expect(await screen.findByLabelText("Gallery")).toBeTruthy();
    expect(screen.getByLabelText("Camera")).toBeTruthy();
    expect(screen.getByLabelText("File")).toBeTruthy();
    await fireEvent.press(screen.getByTestId(`${prefix}-attach-cancel`));
    await waitFor(() => expect(screen.queryByTestId(`${prefix}-attach-gallery`)).toBeNull());
    expect(mockExempt.calls).toEqual([]);
  });

  it("gallery photo: picker inside the exemption, re-encoded, sent as an image with a .jpg name and a preview", async () => {
    const m = await mount();
    const pickedUri = `file:///cache/ImagePicker/${randomId("p")}.heic`;
    imagePicker.launchImageLibraryAsync.mockImplementationOnce(async () => {
      expect(mockExempt.open).toBe(1);
      return { canceled: false, assets: [{ uri: pickedUri, fileName: "IMG_7.HEIC", mimeType: "image/heic", type: "image", width: 4032, height: 3024 }] };
    });
    await choose("gallery");
    await waitFor(() => expect(m.sent()).toHaveLength(1));
    expect(mockExempt.calls).toHaveLength(1);
    expect(mockExempt.calls[0]!.maxMs).toBeGreaterThanOrEqual(60_000);
    expect(mockExempt.calls[0]!.maxMs).toBeLessThanOrEqual(120_000);
    const { target, input: media } = m.sent()[0]!;
    expect(target).toBe(m.id);
    expect(media).toMatchObject({ kind: "image", mimeType: "image/jpeg", fileName: "IMG_7.jpg", uri: "file:///cache/manipulated/clean.jpg", width: 2048, height: 1536 });
    expect(media.thumbnail).toEqual(new Uint8Array([0xff, 0xd8, 1, 2, 3]));
    expect(mockDeleted).toContain(pickedUri); // the picker's copy (with EXIF) is gone
  });

  it("camera: permission dialog and camera are each exempt; denied → message, nothing sent", async () => {
    const m = await mount();
    imagePicker.getCameraPermissionsAsync.mockResolvedValueOnce({ granted: false, canAskAgain: true, status: "undetermined" });
    imagePicker.requestCameraPermissionsAsync.mockResolvedValueOnce({ granted: false, canAskAgain: false, status: "denied" });
    await choose("camera");
    expect(await screen.findByText(CAMERA_DENIED_TEXT)).toBeTruthy();
    expect(mockExempt.calls).toHaveLength(1);
    expect(imagePicker.launchCameraAsync).not.toHaveBeenCalled();
    expect(m.sent()).toEqual([]);
  });

  it("file (PDF): document picker inside the exemption; sent as a file with its name, no warning", async () => {
    const m = await mount();
    const uri = `file:///cache/DocumentPicker/${randomId("d")}.pdf`;
    mockFiles.set(uri, buildPdf({ dirty: true }));
    documentPicker.getDocumentAsync.mockImplementationOnce(async () => {
      expect(mockExempt.open).toBe(1);
      return { canceled: false, assets: [{ uri, name: "Quarterly report.pdf", mimeType: "application/pdf", size: 1000 }] };
    });
    const alert = jest.spyOn(Alert, "alert");
    await choose("file");
    await waitFor(() => expect(m.sent()).toHaveLength(1));
    expect(m.sent()[0]!.input).toMatchObject({ kind: "file", uri, fileName: "Quarterly report.pdf", mimeType: "application/pdf" });
    expect(m.sent()[0]!.input.allowUnchecked).toBeUndefined();
    expect(alert).not.toHaveBeenCalled();
    alert.mockRestore();
  });

  it.each([
    { answer: "Cancel", sends: false },
    { answer: "Send anyway", sends: true },
  ])("a file that cannot be cleaned: warning first; $answer", async ({ answer, sends }) => {
    const m = await mount();
    const uri = `file:///cache/DocumentPicker/${randomId("d")}.bin`;
    mockFiles.set(uri, patternBytes(2_000, 3));
    documentPicker.getDocumentAsync.mockResolvedValueOnce({ canceled: false, assets: [{ uri, name: "data.bin", mimeType: "application/octet-stream", size: 2000 }] });
    const alert = jest.spyOn(Alert, "alert").mockImplementation((title, _msg, buttons?: AlertButton[]) => {
      expect(title).toBe(UNCLEANABLE_FILE_TITLE);
      buttons?.find((b) => b.text === answer)?.onPress?.();
    });
    await choose("file");
    await waitFor(() => expect(alert).toHaveBeenCalledTimes(1));
    if (sends) {
      await waitFor(() => expect(m.sent()).toHaveLength(1));
      expect(m.sent()[0]!.input).toMatchObject({ kind: "file", fileName: "data.bin", allowUnchecked: true });
    } else {
      await waitFor(() => expect(mockDeleted).toContain(uri));
      expect(m.sent()).toEqual([]);
    }
    alert.mockRestore();
  });

  it("gallery video: sent as video (the MP4/MOV sanitizer runs in the transfer)", async () => {
    const m = await mount();
    const uri = `file:///cache/ImagePicker/${randomId("v")}.mp4`;
    mockFiles.set(uri, patternBytes(500, 4));
    imagePicker.launchImageLibraryAsync.mockResolvedValueOnce({ canceled: false, assets: [{ uri, fileName: "clip.mp4", mimeType: "video/mp4", type: "video", duration: 2500, width: 720, height: 1280 }] });
    await choose("gallery");
    await waitFor(() => expect(m.sent()).toHaveLength(1));
    expect(m.sent()[0]!.input).toMatchObject({ kind: "video", uri, mimeType: "video/mp4", durationMs: 2500, fileName: "clip.mp4" });
  });
});
