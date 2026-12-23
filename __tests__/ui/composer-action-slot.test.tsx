/**
 * The morphing record / send button area (ComposerActionSlot): it is the only subscriber of the
 * draft's "has text" flag, so flipping Record ⇄ Send never re-renders ChatRoom / GroupRoom
 * (parity), the send button is a plain icon (no Reanimated crossfade), and the blocked /
 * recording states are preserved. Every test builds its own ids, services and draft handles.
 */
import React from "react";
import { View } from "react-native";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react-native";

import ChatRoomScreen from "@/app/ChatRoom";
import GroupRoomScreen from "@/app/GroupRoom";
import { ComposerActionSlot } from "@/components/composer/composer-action-slot";
import { COMPOSER_SEND_DISABLED_OPACITY, ComposerSendButton } from "@/components/composer/composer-send-button";
import type { ComposerDraftHandle } from "@/hooks/use-composer-draft";
import { RECORD_HINT_TEXT } from "@/stores/input-store";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

const mockCrossfade = jest.fn();
jest.mock("@/components/dual-icon-crossfade", () => {
  const actual = jest.requireActual("@/components/dual-icon-crossfade");
  return {
    ...actual,
    DualIconCrossfade: (props: unknown) => {
      mockCrossfade(props);
      return null;
    },
  };
});

const expoRouter = jest.requireMock("expo-router") as { useLocalSearchParams: jest.Mock };

/** A controllable draft handle: the same contract as the real one (get / subscribe). */
function fakeDraft(initial = "") {
  let text = initial;
  const listeners = new Set<() => void>();
  const handle: ComposerDraftHandle = {
    get: () => text,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
  return {
    handle,
    put(next: string) {
      text = next;
      for (const l of [...listeners]) l();
    },
  };
}

function Slot(props: Partial<React.ComponentProps<typeof ComposerActionSlot>> & { draft: ComposerDraftHandle }) {
  return (
    <ComposerActionSlot
      recordingLive={false}
      sendBlockMessage={null}
      recordHintSeen={true}
      onDismissRecordHint={() => undefined}
      recordHintTestID="slot-hint"
      renderRecordControls={() => <View testID="slot-record" />}
      renderSendButton={() => <View testID="slot-send" />}
      {...props}
    />
  );
}

describe("ComposerActionSlot", () => {
  it("flips Record → Send → Record as the draft goes non-blank / blank (whitespace does not count)", async () => {
    const d = fakeDraft();
    await render(<Slot draft={d.handle} />);
    expect(screen.getByTestId("slot-record")).toBeTruthy();
    expect(screen.queryByTestId("slot-send")).toBeNull();

    await act(() => d.put("   "));
    expect(screen.getByTestId("slot-record")).toBeTruthy();

    await act(() => d.put(" hi "));
    expect(screen.getByTestId("slot-send")).toBeTruthy();
    expect(screen.queryByTestId("slot-record")).toBeNull();

    await act(() => d.put(""));
    expect(screen.getByTestId("slot-record")).toBeTruthy();
    expect(screen.queryByTestId("slot-send")).toBeNull();
  });

  it("re-renders only on the empty ⇄ non-empty flip, never per keystroke", async () => {
    const d = fakeDraft();
    let sendRenders = 0;
    await render(
      <Slot
        draft={d.handle}
        renderSendButton={() => {
          sendRenders++;
          return <View testID="slot-send" />;
        }}
      />,
    );
    await act(() => d.put("h"));
    const afterFlip = sendRenders;
    expect(afterFlip).toBeGreaterThan(0);
    for (const t of ["he", "hel", "hell", "hello"]) await act(() => d.put(t));
    expect(sendRenders).toBe(afterFlip);
  });

  it("shows the one-time hint only while empty, not recording, not blocked and not yet seen", async () => {
    const d = fakeDraft();
    const { rerender } = await render(<Slot draft={d.handle} recordHintSeen={false} />);
    expect(screen.getByText(RECORD_HINT_TEXT)).toBeTruthy();

    await act(() => d.put("x"));
    expect(screen.queryByText(RECORD_HINT_TEXT)).toBeNull();
    await act(() => d.put(""));
    expect(screen.getByText(RECORD_HINT_TEXT)).toBeTruthy();

    await rerender(<Slot draft={d.handle} recordHintSeen={false} recordingLive />);
    expect(screen.queryByText(RECORD_HINT_TEXT)).toBeNull();
    await rerender(<Slot draft={d.handle} recordHintSeen={false} sendBlockMessage="blocked" />);
    expect(screen.queryByText(RECORD_HINT_TEXT)).toBeNull();
    await rerender(<Slot draft={d.handle} recordHintSeen />);
    expect(screen.queryByText(RECORD_HINT_TEXT)).toBeNull();
  });

  it("blocked and not recording: the (disabled) send button stands in for record; a live recording keeps its controls", async () => {
    const d = fakeDraft();
    const { rerender } = await render(<Slot draft={d.handle} sendBlockMessage="Blocked: identity changed" />);
    expect(screen.getByTestId("slot-send")).toBeTruthy();
    expect(screen.queryByTestId("slot-record")).toBeNull();

    await rerender(<Slot draft={d.handle} sendBlockMessage="Blocked: identity changed" recordingLive />);
    expect(screen.getByTestId("slot-record")).toBeTruthy();
    expect(screen.queryByTestId("slot-send")).toBeNull();

    // Text wins over a live recording flag, exactly like the old screen-level `isSendOnly`.
    await act(() => d.put("typed"));
    expect(screen.getByTestId("slot-send")).toBeTruthy();
  });

  it("picks up text the draft already holds at mount", async () => {
    await render(<Slot draft={fakeDraft("restored draft").handle} />);
    expect(screen.getByTestId("slot-send")).toBeTruthy();
  });
});

describe("ComposerSendButton", () => {
  beforeEach(() => mockCrossfade.mockClear());

  it("is a plain icon button: no DualIconCrossfade, testID / accessibility / press preserved", async () => {
    const onPress = jest.fn();
    const testID = randomId("send");
    await render(<ComposerSendButton onPress={onPress} color="#123456" iconColor="#ffffff" testID={testID} />);
    const button = screen.getByTestId(testID);
    expect(button.props.accessibilityRole).toBe("button");
    expect(button.props.accessibilityLabel).toBe("Send message");
    expect(button.props.accessibilityState).toEqual({ disabled: false });
    expect(mockCrossfade).not.toHaveBeenCalled();
    await fireEvent.press(button);
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it("disabled: greyed out, ignores taps and tells screen readers why", async () => {
    const onPress = jest.fn();
    await render(
      <ComposerSendButton onPress={onPress} color="#123456" iconColor="#ffffff" disabled disabledReason="Reason X" testID="dis-send" />,
    );
    const button = screen.getByTestId("dis-send");
    expect(button.props.accessibilityHint).toBe("Reason X");
    expect(button.props.accessibilityState).toEqual({ disabled: true });
    const flat = ([] as object[]).concat(button.props.style).flat(3).filter(Boolean) as { opacity?: number }[];
    expect(flat.some((s) => s.opacity === COMPOSER_SEND_DISABLED_OPACITY)).toBe(true);
    await fireEvent.press(button);
    expect(onPress).not.toHaveBeenCalled();
    expect(mockCrossfade).not.toHaveBeenCalled();
  });
});

function roomServices(id: string, isGroup: boolean) {
  return mockAppServices({
    messageStore: { listByConversation: jest.fn(async () => []) } as never,
    conversationStore: {
      getById: jest.fn(async () =>
        isGroup ? null : { id, peerUserId: randomId("peer"), peerDeviceId: randomId("dev"), peerUsername: "peer" },
      ),
    } as never,
    attachmentStore: { get: jest.fn(async () => null) } as never,
    syncService: {
      sendOutgoing: jest.fn(),
      sendGroupOutgoing: jest.fn(),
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
}

const rooms = [
  { name: "ChatRoom", Screen: ChatRoomScreen, isGroup: false, input: "chat-composer-input", send: "chat-composer-send" },
  { name: "GroupRoom", Screen: GroupRoomScreen, isGroup: true, input: "group-composer-input", send: "group-composer-send-button" },
] as const;

describe.each(rooms)("$name: Record ⇄ Send does not re-render the screen", ({ Screen, isGroup, input, send }) => {
  it("typing the first character, then clearing, flips the button without a single screen render", async () => {
    const id = randomId("room");
    expoRouter.useLocalSearchParams.mockReturnValue({ id, name: "Room" });
    await renderWithServices(<Screen />, roomServices(id, isGroup));
    await screen.findByTestId(input);
    expect(screen.queryByTestId(send)).toBeNull();
    await act(async () => undefined);

    // The screen reads its route params on every render: that is the render counter.
    const before = expoRouter.useLocalSearchParams.mock.calls.length;
    // changeText only (no focus / blur events: focus state is the screen's own, unrelated state).
    await fireEvent.changeText(screen.getByTestId(input), "h");
    await waitFor(() => expect(screen.getByTestId(send)).toBeTruthy());
    await fireEvent.changeText(screen.getByTestId(input), "hey");
    await fireEvent.changeText(screen.getByTestId(input), "");
    await waitFor(() => expect(screen.queryByTestId(send)).toBeNull());
    expect(expoRouter.useLocalSearchParams.mock.calls.length - before).toBe(0);
  });
});

