import { act, renderHook, waitFor } from "@testing-library/react-native";

import { useConversationMessages } from "@/hooks/use-conversation-messages";
import { localMessageToUi } from "@/lib/chat/local-message-ui";
import type { LocalAttachment, LocalMessage } from "@/lib/db/types";
import { useAppServices } from "@/lib/services/app-services-context";
import { MemoryAttachmentStore, MemoryMessageStore } from "@/lib/test/memory-stores";

jest.mock("@/lib/services/app-services-context", () => ({
  useAppServices: jest.fn(),
}));
jest.mock("@/lib/providers/app-lock-provider", () => ({
  useAppLock: () => ({ dbReady: true, lockEpoch: 0 }),
}));

let seq = 0;
const uid = (p: string) => `${p}-${Date.now().toString(36)}-${++seq}`;

function videoRows(opts: { groupId?: string } = {}) {
  const conversationId = uid(opts.groupId ? "group" : "conv");
  const attachmentId = uid("att");
  const messageId = uid("msg");
  const plain = `file:///data/user/0/app/cache/Camera/${uid("rec")}.mp4`;
  const message: LocalMessage = {
    id: messageId,
    clientId: uid("client"),
    conversationId,
    direction: "outgoing",
    kind: "video",
    plaintext: "",
    status: "uploading",
    senderDeviceId: uid("dev"),
    createdAt: 1000,
    attachmentId,
  };
  const attachment: LocalAttachment = {
    attachmentId,
    messageId,
    kind: "video",
    mimeType: "video/mp4",
    plainSizeBytes: 100,
    chunkSize: 64,
    chunkCount: 2,
    mediaKey: new Uint8Array(32),
    noncePrefix: new Uint8Array(8),
    localUri: plain,
    sourceUri: plain,
    groupId: opts.groupId,
    atRestEncrypted: false,
    transferState: "uploading",
    uploadedChunks: [],
    downloadedChunks: [],
    createdAt: 1000,
    updatedAt: 1000,
  };
  return { conversationId, attachmentId, message, attachment, plain };
}

describe("useConversationMessages: attachments follow their stored record", () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it.each([
    ["1:1 chat", undefined],
    ["group chat", "group-fixture"],
  ])(
    "%s: outgoing video leaves the deleted plaintext recording and switches to encrypted playback",
    async (_label, groupId) => {
      const messageStore = new MemoryMessageStore();
      const attachmentStore = new MemoryAttachmentStore();
      const registered = new Set<string>();
      const mediaVault = {
        registerForPlayback: jest.fn(async (row: LocalAttachment) => {
          registered.add(row.attachmentId);
          return true;
        }),
        clearOnLock: jest.fn(async () => registered.clear()),
      };
      (useAppServices as jest.Mock).mockReturnValue({
        messageStore,
        attachmentStore,
        mediaVault,
        disappearing: undefined,
      });

      const f = videoRows({ groupId });
      await messageStore.insert(f.message);
      await attachmentStore.upsert(f.attachment);

      const { result } = renderHook(() => useConversationMessages(f.conversationId));
      await waitFor(() => expect(result.current.attachments[f.attachmentId]).toBeDefined());

      // Still uploading: the plaintext recording is what the bubble would play.
      const early = localMessageToUi(
        result.current.messages[0]!,
        "peer",
        [],
        result.current.attachments[f.attachmentId],
      );
      expect(early.mediaUri).toBe(f.plain);
      expect(early.encryptedPlayback).toBe(false);

      // Upload finishes: ciphertext is stored, the plaintext recording is deleted.
      const genc = `file:///data/user/0/app/files/gdot-media/${f.attachmentId}.genc`;
      await attachmentStore.upsert({
        ...f.attachment,
        localUri: genc,
        sourceUri: undefined,
        atRestEncrypted: true,
        transferState: "available",
        updatedAt: 2000,
      });

      // The screen's own periodic refresh (5 s) must pick the change up without a remount.
      await act(async () => {
        jest.advanceTimersByTime(5_000);
      });
      await waitFor(() =>
        expect(result.current.attachments[f.attachmentId]?.localUri).toBe(genc),
      );

      const late = localMessageToUi(
        result.current.messages[0]!,
        "peer",
        [],
        result.current.attachments[f.attachmentId],
      );
      expect(late.encryptedPlayback).toBe(true);
      expect(late.mediaUri).toBeUndefined();
      expect(registered.has(f.attachmentId)).toBe(true);
    },
  );

  it("does not re-read a settled attachment on every refresh", async () => {
    const messageStore = new MemoryMessageStore();
    const attachmentStore = new MemoryAttachmentStore();
    const mediaVault = {
      registerForPlayback: jest.fn(async () => true),
      clearOnLock: jest.fn(async () => undefined),
    };
    (useAppServices as jest.Mock).mockReturnValue({
      messageStore,
      attachmentStore,
      mediaVault,
      disappearing: undefined,
    });
    const f = videoRows();
    await messageStore.insert(f.message);
    await attachmentStore.upsert({
      ...f.attachment,
      localUri: `file:///x/${f.attachmentId}.genc`,
      sourceUri: undefined,
      atRestEncrypted: true,
      transferState: "available",
    });
    const get = jest.spyOn(attachmentStore, "get");

    const { result } = renderHook(() => useConversationMessages(f.conversationId));
    await waitFor(() =>
      expect(result.current.attachments[f.attachmentId]?.nativePlaybackReady).toBe(true),
    );
    const readsAfterFirstLoad = get.mock.calls.length;
    await act(async () => {
      jest.advanceTimersByTime(5_000);
    });
    await act(async () => {
      jest.advanceTimersByTime(5_000);
    });
    expect(get.mock.calls.length).toBe(readsAfterFirstLoad);
    // …but the native session is kept alive on each refresh (cheap no-op while registered).
    expect(mediaVault.registerForPlayback.mock.calls.length).toBeGreaterThan(1);
  });
});
