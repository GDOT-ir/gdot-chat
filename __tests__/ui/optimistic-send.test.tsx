/**
 * Optimistic send on both chat screens (milestone 1, 1:1 ⇄ group parity): the composer clears
 * and the pending bubble shows up immediately from the local insert (live message-change event),
 * without waiting for the network send; rapid sends all show in order; a send that stored
 * nothing gives the text back; typing never re-renders the screen (the action slot flips on its own).
 * Every test builds its own ids, stores and fake sync service.
 */
import React, { useRef } from "react";
import { Text } from "react-native";
import { act, fireEvent, screen, userEvent, waitFor } from "@testing-library/react-native";

import ChatRoomScreen from "@/app/ChatRoom";
import GroupRoomScreen from "@/app/GroupRoom";
import { ComposerDraftInput } from "@/components/composer/composer-draft-input";
import { useComposerDraft, useDraftHasText, type ComposerDraftHandle } from "@/hooks/use-composer-draft";
import { MessageChangeBus, withMessageChangeNotifications } from "@/lib/chat/message-change-bus";
import type { LocalMessage } from "@/lib/db/types";
import { markSendNotQueued } from "@/lib/session/send-errors";
import { MemoryMessageStore } from "@/lib/test/memory-stores";
import { useReactionsStore } from "@/stores/reactions-store";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

const expoRouter = jest.requireMock("expo-router") as { useLocalSearchParams: jest.Mock };

type Gate = { resolve: () => void; reject: (e: unknown) => void };

/** Fake SyncService with the real store contract: insert pending row (emits) → network later. */
function fakeSync(messageStore: MemoryMessageStore, opts: { failNotQueued?: boolean } = {}) {
  const bus = new MessageChangeBus();
  const store = withMessageChangeNotifications(messageStore, bus);
  const gates: Gate[] = [];
  let clock = Date.now();
  const send = jest.fn(async (conversationId: string, text: string) => {
    if (opts.failNotQueued) throw markSendNotQueued(new Error("Message could not be sent."));
    const row: LocalMessage = {
      id: randomId("msg"),
      clientId: randomId("c"),
      conversationId,
      direction: "outgoing",
      kind: "text",
      plaintext: text,
      status: "pending",
      senderDeviceId: "me",
      createdAt: ++clock,
    };
    await store.insert(row);
    await new Promise<void>((resolve, reject) => gates.push({ resolve, reject }));
    await store.updateStatus(row.id, "sent");
  });
  return { bus, store, send, gates };
}

const rooms = [
  { name: "ChatRoom", Screen: ChatRoomScreen, input: "chat-composer-input", kind: "cid", sendKey: "sendOutgoing" },
  { name: "GroupRoom", Screen: GroupRoomScreen, input: "group-composer-input", kind: "gid", sendKey: "sendGroupOutgoing" },
] as const;

function services(id: string, sync: ReturnType<typeof fakeSync>, messageStore: MemoryMessageStore) {
  const userId = randomId("u");
  return mockAppServices({
    messageStore: messageStore as never,
    draftStore: {
      get: jest.fn(async () => ""),
      set: jest.fn(async () => undefined),
      clear: jest.fn(async () => undefined),
    } as never,
    conversationStore: {
      getById: jest.fn(async () => ({
        id,
        peerUserId: randomId("peer"),
        peerDeviceId: randomId("dev"),
        peerUsername: "peer",
      })),
    } as never,
    attachmentStore: { get: jest.fn(async () => null) } as never,
    syncService: {
      sendOutgoing: sync.send,
      sendGroupOutgoing: sync.send,
      sendOutgoingMedia: jest.fn(async () => undefined),
      sendGroupOutgoingMedia: jest.fn(async () => undefined),
      sendReaction: jest.fn(async () => undefined),
      getGroupReceiptAggregate: jest.fn(async () => null),
      markGroupMessagesRead: jest.fn(async () => undefined),
      setReactionAppliedHandler: jest.fn(),
      retryIdentityQuarantine: jest.fn(),
      onMessagesChanged: (l: (ids: readonly string[] | null) => void) => sync.bus.subscribe(l),
    } as never,
    signalService: {
      getIdentityTrust: jest.fn(async () => ({ keyChanged: false })),
      acceptNewIdentityKey: jest.fn(),
      getSafetyNumber: jest.fn(async () => "12345678901234567890"),
    } as never,
    identityStore: {
      getLocalIdentity: jest.fn(async () => ({ userId, deviceId: randomId("d") })),
    } as never,
    groupStore: {
      getGroup: jest.fn(async () => ({ id })),
      touchPreview: jest.fn(async () => undefined),
      listMembers: jest.fn(async () => []),
    } as never,
    reactionStore: {
      listForConversation: jest.fn(async () => new Map()),
      userHasReaction: jest.fn(async () => false),
    } as never,
  });
}

beforeEach(() => {
  useReactionsStore.setState({ byConversation: {} });
});

describe.each(rooms)("$name optimistic send", ({ Screen, input, kind }) => {
  it("clears the composer and shows the pending bubble before the network send finishes", async () => {
    const id = randomId(kind);
    expoRouter.useLocalSearchParams.mockReturnValue({ id, name: "Optimistic" });
    const messageStore = new MemoryMessageStore();
    const sync = fakeSync(messageStore);
    const user = userEvent.setup();
    renderWithServices(<Screen />, services(id, sync, messageStore));
    await waitFor(() => expect(screen.getByTestId(input)).toBeTruthy());

    const text = `fast_${randomId("t")}`;
    await user.type(screen.getByTestId(input), text);
    await user.press(screen.getByLabelText("Send message"));

    // Network is still pending (gate not released), yet the UI is already done.
    await waitFor(() => expect(screen.getByText(text)).toBeTruthy());
    expect(screen.getByTestId(input).props.value).toBe("");
    expect(sync.gates).toHaveLength(1);
    expect(sync.send).toHaveBeenCalledWith(id, text);

    await act(async () => {
      sync.gates[0]!.resolve();
    });
  });

  it("rapid sends: every message shows immediately and in order while all are still in flight", async () => {
    const id = randomId(kind);
    expoRouter.useLocalSearchParams.mockReturnValue({ id, name: "Rapid" });
    const messageStore = new MemoryMessageStore();
    const sync = fakeSync(messageStore);
    const user = userEvent.setup();
    renderWithServices(<Screen />, services(id, sync, messageStore));
    await waitFor(() => expect(screen.getByTestId(input)).toBeTruthy());

    const texts = [0, 1, 2].map((i) => `rapid${i}_${randomId("t")}`);
    for (const t of texts) {
      await user.type(screen.getByTestId(input), t);
      await user.press(screen.getByLabelText("Send message"));
      expect(screen.getByTestId(input).props.value).toBe("");
    }
    await waitFor(() => {
      for (const t of texts) expect(screen.getByText(t)).toBeTruthy();
    });
    expect(sync.send.mock.calls.map((c) => c[1])).toEqual(texts);
    expect(sync.gates).toHaveLength(texts.length); // none finished yet
    const stored = (await messageStore.listByConversation(id, 50)).map((m) => m.plaintext);
    expect(stored).toEqual(texts);

    await act(async () => {
      for (const g of sync.gates) g.resolve();
    });
  });

  it("a send that stored nothing puts the text back into the composer", async () => {
    const id = randomId(kind);
    expoRouter.useLocalSearchParams.mockReturnValue({ id, name: "Restore" });
    const messageStore = new MemoryMessageStore();
    const sync = fakeSync(messageStore, { failNotQueued: true });
    const user = userEvent.setup();
    renderWithServices(<Screen />, services(id, sync, messageStore));
    await waitFor(() => expect(screen.getByTestId(input)).toBeTruthy());
    const text = `keep_${randomId("t")}`;
    await user.type(screen.getByTestId(input), text);
    await user.press(screen.getByLabelText("Send message"));
    await waitFor(() => expect(screen.getByTestId(input).props.value).toBe(text));
    expect(await messageStore.listByConversation(id, 10)).toEqual([]);
  });

  it("a message arriving while the chat is open shows up from the change event (no polling wait)", async () => {
    const id = randomId(kind);
    expoRouter.useLocalSearchParams.mockReturnValue({ id, name: "Incoming" });
    const messageStore = new MemoryMessageStore();
    const sync = fakeSync(messageStore);
    renderWithServices(<Screen />, services(id, sync, messageStore));
    await waitFor(() => expect(screen.getByTestId(input)).toBeTruthy());
    const text = `incoming_${randomId("t")}`;
    await act(async () => {
      await sync.store.insert({
        id: randomId("msg"),
        clientId: randomId("c"),
        conversationId: id,
        direction: "incoming",
        kind: "text",
        plaintext: text,
        status: "delivered",
        senderDeviceId: "peer-dev",
        senderUserId: randomId("peer"),
        createdAt: Date.now(),
      });
    });
    // waitFor's default timeout (1 s) is far below the 30 s fallback refresh.
    await waitFor(() => expect(screen.getByText(text)).toBeTruthy());
  });
});

describe("composer draft isolation", () => {
  it("typing re-renders the text box only; the screen never re-renders, not even on empty ⇄ non-empty", async () => {
    const conversationId = randomId("cid");
    const screenRenders = { n: 0 };
    const inputRenders = { n: 0 };
    const draftStore = {
      get: jest.fn(async () => ""),
      set: jest.fn(async () => undefined),
      clear: jest.fn(async () => undefined),
    };
    const svc = mockAppServices({ draftStore: draftStore as never });

    function CountingInput(props: React.ComponentProps<typeof ComposerDraftInput>) {
      inputRenders.n++;
      return <ComposerDraftInput {...props} />;
    }
    const MemoInput = React.memo(CountingInput);

    function FakeScreen() {
      screenRenders.n++;
      const { draft, setDraft } = useComposerDraft(conversationId);
      const ref = useRef(null);
      return (
        <>
          <MemoInput ref={ref} draft={draft} onChangeDraft={setDraft} testID="iso-input" />
          <HasTextMarker draft={draft} />
        </>
      );
    }
    function HasTextMarker({ draft }: { draft: ComposerDraftHandle }) {
      return useDraftHasText(draft) ? <Text testID="iso-has-text">has text</Text> : null;
    }

    renderWithServices(<FakeScreen />, svc);
    await waitFor(() => expect(draftStore.get).toHaveBeenCalled());
    const screenBefore = screenRenders.n;
    const inputBefore = inputRenders.n;

    const word = "hello world";
    for (let i = 1; i <= word.length; i++) {
      fireEvent.changeText(screen.getByTestId("iso-input"), word.slice(0, i));
    }
    expect(screen.getByTestId("iso-input").props.value).toBe(word);
    expect(screen.getByTestId("iso-has-text")).toBeTruthy();
    // 11 keystrokes (incl. the empty → non-empty flip): the screen itself never re-rendered.
    expect(screenRenders.n - screenBefore).toBe(0);
    // The memoized wrapper gets no new props per keystroke (the box subscribes on its own).
    expect(inputRenders.n - inputBefore).toBeLessThanOrEqual(2);

    const flipped = screenRenders.n;
    fireEvent.changeText(screen.getByTestId("iso-input"), "");
    expect(screenRenders.n - flipped).toBe(0);
    expect(screen.queryByTestId("iso-has-text")).toBeNull();
    expect(screen.getByTestId("iso-input").props.value).toBe("");
  });
});
