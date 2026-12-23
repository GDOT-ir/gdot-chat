import { act, renderHook, waitFor } from "@testing-library/react-native";

import {
  MESSAGE_CHANGE_COALESCE_MS,
  MESSAGE_REFRESH_FALLBACK_MS,
  useConversationMessages,
} from "@/hooks/use-conversation-messages";
import { MessageChangeBus, withMessageChangeNotifications } from "@/lib/chat/message-change-bus";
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

      const { result } = await renderHook(() => useConversationMessages(f.conversationId));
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

      // The screen's safety-net refresh must pick the change up without a remount, even when
      // no change event arrives (here the stores are plain memory stores, no events).
      await act(async () => {
        jest.advanceTimersByTime(MESSAGE_REFRESH_FALLBACK_MS);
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

    const { result } = await renderHook(() => useConversationMessages(f.conversationId));
    await waitFor(() =>
      expect(result.current.attachments[f.attachmentId]?.nativePlaybackReady).toBe(true),
    );
    const readsAfterFirstLoad = get.mock.calls.length;
    await act(async () => {
      jest.advanceTimersByTime(MESSAGE_REFRESH_FALLBACK_MS);
    });
    await act(async () => {
      jest.advanceTimersByTime(MESSAGE_REFRESH_FALLBACK_MS);
    });
    expect(get.mock.calls.length).toBe(readsAfterFirstLoad);
    // …but the native session is kept alive on each refresh (cheap no-op while registered).
    expect(mediaVault.registerForPlayback.mock.calls.length).toBeGreaterThan(1);
  });
});

function textRow(conversationId: string, plaintext: string, createdAt: number): LocalMessage {
  return {
    id: uid("msg"),
    clientId: uid("client"),
    conversationId,
    direction: "incoming",
    kind: "text",
    plaintext,
    status: "delivered",
    senderDeviceId: uid("dev"),
    createdAt,
  };
}

describe("useConversationMessages: live message-change events", () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  function setup() {
    const raw = new MemoryMessageStore();
    const bus = new MessageChangeBus();
    const store = withMessageChangeNotifications(raw, bus);
    (useAppServices as jest.Mock).mockReturnValue({
      messageStore: raw,
      attachmentStore: new MemoryAttachmentStore(),
      mediaVault: {
        registerForPlayback: jest.fn(async () => true),
        clearOnLock: jest.fn(async () => undefined),
      },
      disappearing: undefined,
      syncService: { onMessagesChanged: (l: (ids: readonly string[] | null) => void) => bus.subscribe(l) },
    });
    return { raw, bus, store };
  }

  it.each([["1:1 chat"], ["group chat"]])(
    "%s: an insert for this chat shows up after the short coalesce delay, not the fallback poll",
    async () => {
      const { store, bus } = setup();
      const cid = uid("chat");
      const { result, unmount } = await renderHook(() => useConversationMessages(cid));
      await waitFor(() => expect(result.current.messages).toEqual([]));
      expect(bus.listenerCount()).toBe(1);

      await act(async () => {
        await store.insert(textRow(cid, "live-1", 10));
      });
      await act(async () => {
        jest.advanceTimersByTime(MESSAGE_CHANGE_COALESCE_MS);
      });
      await waitFor(() => expect(result.current.messages.map((m) => m.plaintext)).toEqual(["live-1"]));
      expect(MESSAGE_CHANGE_COALESCE_MS).toBeLessThan(MESSAGE_REFRESH_FALLBACK_MS);
      await unmount();
      expect(bus.listenerCount()).toBe(0);
    },
  );

  it("events for another chat do not reload; a burst coalesces into one reload", async () => {
    const { raw, store, bus } = setup();
    const cid = uid("chat");
    const other = uid("other");
    const list = jest.spyOn(raw, "listByConversation");
    const { result } = await renderHook(() => useConversationMessages(cid));
    await waitFor(() => expect(result.current.messages).toEqual([]));
    const baseline = list.mock.calls.filter((c) => c[0] === cid).length;

    await act(async () => {
      await store.insert(textRow(other, "not-mine", 5));
      jest.advanceTimersByTime(MESSAGE_CHANGE_COALESCE_MS * 2);
    });
    expect(list.mock.calls.filter((c) => c[0] === cid).length).toBe(baseline);

    await act(async () => {
      for (let i = 0; i < 5; i++) bus.emit(cid);
      jest.advanceTimersByTime(MESSAGE_CHANGE_COALESCE_MS);
    });
    await waitFor(() =>
      expect(list.mock.calls.filter((c) => c[0] === cid).length).toBe(baseline + 1),
    );
  });

  it("an unchanged reload keeps the same messages array (no re-render of the list)", async () => {
    const { store, bus } = setup();
    const cid = uid("chat");
    await store.insert(textRow(cid, "steady", 1));
    const { result } = await renderHook(() => useConversationMessages(cid));
    await waitFor(() => expect(result.current.messages).toHaveLength(1));
    const before = result.current.messages;
    await act(async () => {
      bus.emit(cid);
      jest.advanceTimersByTime(MESSAGE_CHANGE_COALESCE_MS);
    });
    await act(async () => {
      jest.advanceTimersByTime(MESSAGE_REFRESH_FALLBACK_MS);
    });
    expect(result.current.messages).toBe(before);
  });

  it("a status change replaces only that message object", async () => {
    const { store, bus } = setup();
    const cid = uid("chat");
    const a = textRow(cid, "a", 1);
    const b = { ...textRow(cid, "b", 2), direction: "outgoing" as const, status: "pending" as const };
    await store.insert(a);
    await store.insert(b);
    const { result } = await renderHook(() => useConversationMessages(cid));
    await waitFor(() => expect(result.current.messages).toHaveLength(2));
    const [beforeA, beforeB] = result.current.messages;
    await act(async () => {
      await store.updateStatus(b.id, "sent");
      jest.advanceTimersByTime(MESSAGE_CHANGE_COALESCE_MS);
    });
    await waitFor(() => expect(result.current.messages[1]?.status).toBe("sent"));
    expect(result.current.messages[0]).toBe(beforeA);
    expect(result.current.messages[1]).not.toBe(beforeB);
    expect(bus.listenerCount()).toBe(1);
  });
});

