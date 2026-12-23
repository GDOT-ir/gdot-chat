/**
 * Phase 2 round 7 UI: when a voice or video note is refused because its metadata could not be
 * removed (fail closed), the 1:1 chat and the group show the same message in the composer.
 * The recorder hooks are the real ones; we only capture their "max duration reached" callback
 * to finish a recording without driving the microphone or camera.
 */
import React from "react";
import { act, screen, waitFor } from "@testing-library/react-native";

import ChatRoomScreen from "@/app/ChatRoom";
import GroupRoomScreen from "@/app/GroupRoom";
import { METADATA_STRIP_FAILED_TEXT, MetadataStripError } from "@/lib/media/sanitize";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

type Finish = (r: { uri: string; durationMs: number }) => void;
const mockFinish: { voice?: Finish; video?: Finish } = {};

jest.mock("@/hooks/use-voice-recorder", () => {
  const actual = jest.requireActual("@/hooks/use-voice-recorder");
  return {
    ...actual,
    useVoiceRecorder: (o: { onMaxDuration?: Finish }) => {
      mockFinish.voice = o.onMaxDuration;
      return actual.useVoiceRecorder(o);
    },
  };
});
jest.mock("@/hooks/use-video-recorder", () => {
  const actual = jest.requireActual("@/hooks/use-video-recorder");
  return {
    ...actual,
    useVideoRecorder: (o: { onMaxDuration?: Finish }) => {
      mockFinish.video = o.onMaxDuration;
      return actual.useVideoRecorder(o);
    },
  };
});

const expoRouter = jest.requireMock("expo-router") as { useLocalSearchParams: jest.Mock };

function services(id: string) {
  const refuse = jest.fn(async () => {
    throw new MetadataStripError("audit: box udta");
  });
  return {
    refuse,
    services: mockAppServices({
      draftStore: { get: jest.fn(async () => ""), set: jest.fn(async () => undefined), clear: jest.fn(async () => undefined) } as never,
      messageStore: { listByConversation: jest.fn(async () => []) } as never,
      conversationStore: {
        getById: jest.fn(async () => ({ id, peerUserId: randomId("peer"), peerDeviceId: randomId("dev"), peerUsername: "peer" })),
      } as never,
      attachmentStore: { get: jest.fn(async () => null) } as never,
      syncService: {
        sendOutgoing: jest.fn(),
        sendOutgoingMedia: refuse,
        sendGroupOutgoing: jest.fn(),
        sendGroupOutgoingMedia: refuse,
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
      groupStore: { getGroup: jest.fn(async () => ({ id })), touchPreview: jest.fn(), listMembers: jest.fn(async () => []) } as never,
    }),
  };
}

describe.each([
  { name: "1:1 chat", Screen: ChatRoomScreen, input: "chat-composer-input", groupCall: false },
  { name: "group", Screen: GroupRoomScreen, input: "group-composer-input", groupCall: true },
])("refused media — $name", ({ Screen, input, groupCall }) => {
  for (const kind of ["voice", "video"] as const) {
    it(`a ${kind} note that cannot be cleaned shows "${METADATA_STRIP_FAILED_TEXT}"`, async () => {
      const id = randomId(groupCall ? "gid" : "cid");
      expoRouter.useLocalSearchParams.mockReturnValue({ id, name: "Peer" });
      const s = services(id);
      await renderWithServices(<Screen />, s.services);
      await waitFor(() => expect(screen.getByTestId(input)).toBeTruthy());
      const uri = `file:///rec/${randomId("r")}`;
      await act(async () => {
        mockFinish[kind]!({ uri, durationMs: 1500 });
      });
      await waitFor(() => expect(screen.getByText(METADATA_STRIP_FAILED_TEXT)).toBeTruthy());
      expect(s.refuse).toHaveBeenCalledWith(id, expect.objectContaining({ uri, kind }));
    });
  }
});
