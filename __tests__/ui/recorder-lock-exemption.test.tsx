/**
 * Room-level parity (ChatRoom, GroupRoom): starting a voice recording asks the OS for the
 * microphone only when it is not granted yet, and that request - the only thing that sends the
 * app to the background - runs inside the bounded app-lock exemption. Granted -> no request and
 * no exemption. Denied -> nothing is recorded. Each test builds its own ids and services.
 */
import React from "react";
import { fireEvent, screen, userEvent, waitFor } from "@testing-library/react-native";

import ChatRoomScreen from "@/app/ChatRoom";
import GroupRoomScreen from "@/app/GroupRoom";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

jest.mock("@/lib/session/external-activity-lock-exemption", () => ({
  withExternalActivityLockExemption: jest.fn(async (fn: () => unknown) => fn()),
}));

const expoRouter = jest.requireMock("expo-router") as { useLocalSearchParams: jest.Mock };
const audio = jest.requireMock("expo-audio") as {
  getRecordingPermissionsAsync: jest.Mock;
  requestRecordingPermissionsAsync: jest.Mock;
  useAudioRecorder: () => { prepareToRecordAsync: jest.Mock; record: jest.Mock };
};
const exemption = jest.requireMock("@/lib/session/external-activity-lock-exemption") as {
  withExternalActivityLockExemption: jest.Mock;
};

function chatServices(id: string) {
  return mockAppServices({
    messageStore: { listByConversation: jest.fn(async () => []) } as never,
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
      sendOutgoing: jest.fn(),
      sendOutgoingMedia: jest.fn(),
      sendReaction: jest.fn(),
      setReactionAppliedHandler: jest.fn(),
      retryIdentityQuarantine: jest.fn(),
    } as never,
    signalService: {
      getIdentityTrust: jest.fn(async () => ({ keyChanged: false })),
      acceptNewIdentityKey: jest.fn(),
      getSafetyNumber: jest.fn(async () => "12345678901234567890"),
    } as never,
    identityStore: {
      getLocalIdentity: jest.fn(async () => ({ userId: randomId("u"), deviceId: randomId("d") })),
    } as never,
    groupStore: { getGroup: jest.fn(async () => ({ id })) } as never,
  });
}

function groupServices(id: string) {
  return mockAppServices({
    messageStore: { listByConversation: jest.fn(async () => []) } as never,
    syncService: {
      sendGroupOutgoing: jest.fn(),
      sendGroupOutgoingMedia: jest.fn(),
      sendReaction: jest.fn(),
      getGroupReceiptAggregate: jest.fn(async () => null),
      markGroupMessagesRead: jest.fn(async () => undefined),
      setReactionAppliedHandler: jest.fn(),
    } as never,
    identityStore: {
      getLocalIdentity: jest.fn(async () => ({ userId: randomId("u"), deviceId: randomId("d") })),
    } as never,
    groupStore: {
      getGroup: jest.fn(async () => ({ id })),
      touchPreview: jest.fn(async () => undefined),
      listMembers: jest.fn(async () => []),
    } as never,
  });
}

const rooms = [
  { name: "ChatRoom", Screen: ChatRoomScreen, services: chatServices, input: "chat-composer-input" },
  { name: "GroupRoom", Screen: GroupRoomScreen, services: groupServices, input: "group-composer-input" },
] as const;

/** Presses and holds the mic button (the room's hold timer is ~320 ms). */
async function holdMic() {
  const user = userEvent.setup();
  // GC-15: the empty composer starts on video; switch to voice (the button's "activate" action).
  await fireEvent(await screen.findByLabelText("Hold to record video message"), "accessibilityAction", {
    nativeEvent: { actionName: "activate" },
  });
  const mic = await screen.findByLabelText("Hold to record voice message");
  const touch = { identifier: 1, pageX: 10, pageY: 10, locationX: 10, locationY: 10, timestamp: 1, target: 1, touches: [], changedTouches: [] };
  await fireEvent(mic, "responderGrant", { nativeEvent: touch, touchHistory: { touchBank: [], indexOfSingleActiveTouch: -1, mostRecentTimeStamp: 0, numberActiveTouches: 0 } });
}

describe.each(rooms)("$name: voice record permission and the app-lock exemption", ({ Screen, services, input }) => {
  beforeEach(() => {
    audio.getRecordingPermissionsAsync.mockResolvedValue({ granted: true });
    audio.requestRecordingPermissionsAsync.mockResolvedValue({ granted: true });
    exemption.withExternalActivityLockExemption.mockClear();
  });

  async function mountRoom() {
    const id = randomId("room");
    expoRouter.useLocalSearchParams.mockReturnValue({ id, name: "Room" });
    await renderWithServices(<Screen />, services(id));
    return screen.findByTestId(input);
  }

  it("granted: starts recording without opening the OS prompt and without an exemption", async () => {
    await mountRoom();
    const recorder = audio.useAudioRecorder();
    recorder.record.mockClear();
    await holdMic();
    await waitFor(() => expect(recorder.record).toHaveBeenCalled());
    expect(audio.getRecordingPermissionsAsync).toHaveBeenCalled();
    expect(audio.requestRecordingPermissionsAsync).not.toHaveBeenCalled();
    expect(exemption.withExternalActivityLockExemption).not.toHaveBeenCalled();
  });

  it("not granted: asks once, inside the lock exemption, then records", async () => {
    audio.getRecordingPermissionsAsync.mockResolvedValue({ granted: false });
    await mountRoom();
    const recorder = audio.useAudioRecorder();
    recorder.record.mockClear();
    await holdMic();
    await waitFor(() => expect(recorder.record).toHaveBeenCalled());
    expect(audio.requestRecordingPermissionsAsync).toHaveBeenCalledTimes(1);
    expect(exemption.withExternalActivityLockExemption).toHaveBeenCalledTimes(1);
  });

  it("not granted and denied: the prompt was exempt, nothing is recorded", async () => {
    audio.getRecordingPermissionsAsync.mockResolvedValue({ granted: false });
    audio.requestRecordingPermissionsAsync.mockResolvedValue({ granted: false });
    await mountRoom();
    const recorder = audio.useAudioRecorder();
    recorder.record.mockClear();
    recorder.prepareToRecordAsync.mockClear();
    await holdMic();
    await waitFor(() => expect(audio.requestRecordingPermissionsAsync).toHaveBeenCalledTimes(1));
    expect(exemption.withExternalActivityLockExemption).toHaveBeenCalledTimes(1);
    expect(recorder.prepareToRecordAsync).not.toHaveBeenCalled();
    expect(recorder.record).not.toHaveBeenCalled();
  });
});
