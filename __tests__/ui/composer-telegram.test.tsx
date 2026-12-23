/**
 * GC-15 Telegram-style composer, the same in ChatRoom and GroupRoom (parity):
 *   text box → attach button → one button that morphs:
 *   - text in the box → Send;
 *   - empty box → record (video by default); a quick tap switches video ⇄ voice and the choice is
 *     remembered (also across chats / remounts); a one-time "Hold to record, tap to switch" hint;
 *   - while holding: slide left cancels (nothing is sent), slide up locks (release keeps
 *     recording; "Send recording" sends it).
 *   - composer-fab is gone (no "Switch to voice message" send button any more).
 * Each test builds its own ids and services.
 */
import React from "react";
import { act, fireEvent, screen, userEvent, waitFor } from "@testing-library/react-native";

import ChatRoomScreen from "@/app/ChatRoom";
import GroupRoomScreen from "@/app/GroupRoom";
import { DEFAULT_RECORD_MODE, RECORD_HINT_TEXT, useInputStore } from "@/stores/input-store";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

const expoRouter = jest.requireMock("expo-router") as { useLocalSearchParams: jest.Mock };
const audio = jest.requireMock("expo-audio") as {
  useAudioRecorder: () => { record: jest.Mock; stop: jest.Mock; isRecording: boolean };
};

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
  return { svc, mediaSend: isGroup ? sendGroupOutgoingMedia : sendOutgoingMedia };
}

const rooms = [
  { name: "ChatRoom", Screen: ChatRoomScreen, isGroup: false, prefix: "chat", input: "chat-composer-input", send: "chat-composer-send" },
  { name: "GroupRoom", Screen: GroupRoomScreen, isGroup: true, prefix: "group", input: "group-composer-input", send: "group-composer-send-button" },
] as const;

/** A touch history PanResponder can read (one finger, starting at 0,0). */
function touch(dx: number, dy: number, t: number) {
  const record = {
    touchActive: true,
    startPageX: 0,
    startPageY: 0,
    startTimeStamp: 1,
    currentPageX: dx,
    currentPageY: dy,
    currentTimeStamp: t,
    previousPageX: 0,
    previousPageY: 0,
    previousTimeStamp: 1,
  };
  return {
    nativeEvent: { identifier: 0, pageX: dx, pageY: dy, locationX: dx, locationY: dy, timestamp: t, target: 1, touches: [], changedTouches: [] },
    touchHistory: { touchBank: [record], indexOfSingleActiveTouch: 0, mostRecentTimeStamp: t, numberActiveTouches: 1 },
  };
}

const VOICE = "Hold to record voice message";
const VIDEO = "Hold to record video message";

async function switchMode(label: string) {
  await fireEvent(screen.getByLabelText(label), "accessibilityAction", { nativeEvent: { actionName: "activate" } });
}

describe.each(rooms)("$name: Telegram-style composer", ({ Screen, isGroup, prefix, input, send }) => {
  async function mount() {
    const id = randomId("room");
    expoRouter.useLocalSearchParams.mockReturnValue({ id, name: "Room" });
    const s = services(id, isGroup);
    const view = await renderWithServices(<Screen />, s.svc);
    return { ...s, view, id };
  }

  it("empty box: attach + video record button (default) and the one-time hint; text: Send; no old send-mode button", async () => {
    expect(DEFAULT_RECORD_MODE).toBe("video");
    await mount();
    await screen.findByTestId(input);
    expect(screen.getByLabelText(VIDEO)).toBeTruthy();
    expect(screen.getByTestId(`${prefix}-composer-attach`)).toBeTruthy();
    expect(screen.getByText(RECORD_HINT_TEXT)).toBeTruthy();
    expect(screen.queryByTestId(send)).toBeNull();
    expect(screen.queryByLabelText("Switch to voice message")).toBeNull();

    const user = userEvent.setup();
    await user.type(screen.getByTestId(input), "hi");
    await waitFor(() => expect(screen.getByTestId(send)).toBeTruthy());
    expect(screen.queryByLabelText(VIDEO)).toBeNull();
    expect(screen.getByTestId(`${prefix}-composer-attach`)).toBeTruthy();
    expect(screen.queryByText(RECORD_HINT_TEXT)).toBeNull();

    await user.clear(screen.getByTestId(input));
    await waitFor(() => expect(screen.getByLabelText(VIDEO)).toBeTruthy());
  });

  it("a tap switches video ⇄ voice; the choice is remembered after a remount; the hint is gone for good", async () => {
    const first = await mount();
    await screen.findByTestId(input);
    await switchMode(VIDEO);
    await waitFor(() => expect(screen.getByLabelText(VOICE)).toBeTruthy());
    expect(useInputStore.getState().recordMode).toBe("voice");
    expect(screen.queryByText(RECORD_HINT_TEXT)).toBeNull();
    await first.view.unmount();

    await mount();
    await screen.findByTestId(input);
    expect(screen.getByLabelText(VOICE)).toBeTruthy();
    expect(screen.queryByText(RECORD_HINT_TEXT)).toBeNull();
    await switchMode(VOICE);
    await waitFor(() => expect(screen.getByLabelText(VIDEO)).toBeTruthy());
    expect(useInputStore.getState().recordMode).toBe("video");
  });

  it("tapping the hint dismisses it", async () => {
    await mount();
    await screen.findByTestId(input);
    await fireEvent.press(screen.getByTestId(`${prefix}-record-hint`));
    await waitFor(() => expect(screen.queryByText(RECORD_HINT_TEXT)).toBeNull());
    expect(useInputStore.getState().recordHintSeen).toBe(true);
    expect(useInputStore.getState().recordMode).toBe("video");
  });

  async function startVoiceHold() {
    useInputStore.setState({ recordMode: "voice", recordHintSeen: true });
    const m = await mount();
    await screen.findByTestId(input);
    const recorder = audio.useAudioRecorder();
    recorder.record.mockClear();
    recorder.stop.mockClear();
    const mic = screen.getByLabelText(VOICE);
    await fireEvent(mic, "responderGrant", touch(0, 0, 2));
    await waitFor(() => expect(recorder.record).toHaveBeenCalled());
    // The attach button steps aside while recording.
    await waitFor(() => expect(screen.queryByTestId(`${prefix}-composer-attach`)).toBeNull());
    // Longer than the 1 s minimum, so a release that is not a cancel would send it.
    await act(async () => {
      jest.advanceTimersByTime(1_500);
    });
    return { ...m, mic, recorder };
  }

  it("slide left cancels: the recording is thrown away and nothing is sent", async () => {
    const { mic, recorder, mediaSend } = await startVoiceHold();
    await fireEvent(mic, "responderMove", touch(-140, 0, 10));
    await act(async () => {
      await fireEvent(mic, "responderRelease", touch(-140, 0, 12));
    });
    await waitFor(() => expect(recorder.stop).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByTestId(`${prefix}-composer-attach`)).toBeTruthy());
    expect(mediaSend).not.toHaveBeenCalled();
  });

  it("a normal release (no slide) sends the recording — the control for the cancel test", async () => {
    const { mic, mediaSend } = await startVoiceHold();
    await fireEvent(mic, "responderMove", touch(-10, -5, 10));
    await act(async () => {
      await fireEvent(mic, "responderRelease", touch(-10, -5, 12));
    });
    await waitFor(() => expect(mediaSend).toHaveBeenCalledTimes(1));
  });

  it("slide up locks: releasing keeps recording; Send recording sends it", async () => {
    const { mic, recorder, mediaSend } = await startVoiceHold();
    await fireEvent(mic, "responderMove", touch(0, -120, 10));
    await act(async () => {
      await fireEvent(mic, "responderRelease", touch(0, -120, 12));
    });
    const sendRecording = await screen.findByLabelText("Send recording");
    expect(recorder.stop).not.toHaveBeenCalled();
    expect(mediaSend).not.toHaveBeenCalled();
    await fireEvent.press(sendRecording);
    await waitFor(() => expect(mediaSend).toHaveBeenCalled());
    const media = (mediaSend.mock.calls[0] as unknown[])[1] as { kind: string };
    expect(media.kind).toBe("voice");
  });
});
