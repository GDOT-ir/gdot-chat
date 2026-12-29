import { randomUUID } from "node:crypto";
import React from "react";
import { act, fireEvent, screen, waitFor } from "@testing-library/react-native";

import ChatRoomScreen from "@/app/ChatRoom";
import GroupRoomScreen from "@/app/GroupRoom";
import { createNativeVaultFileAccess } from "@/lib/media/chunk-file.native";
import { MediaPlaybackVault } from "@/lib/media/media-playback-vault";
import { MemoryRandomAccessFile } from "@/lib/media/random-access-file";
import { METADATA_STRIP_FAILED_TEXT } from "@/lib/media/sanitize";
import { auditMp4 } from "@/lib/media/sanitize/audit-mp4";
import { SyncService, type OutgoingMediaInput } from "@/lib/session/sync-service";
import { cleanupDisk, diskState, injectFailure, resetDisk, seedFile } from "@/lib/test/native-expo-fs";
import { nativeTransferRig } from "@/lib/test/native-media-transfer";
import { makeVideo, timingValues, unsupportedVideos } from "@/lib/test/native-video-fixtures";

import { mockAppServices, renderWithServices } from "./helpers";

type Finish = (r: { uri: string; durationMs: number }) => void;
type Source = "recorded" | "gallery" | "camera";
const mockFinish: { video?: Finish } = {};

jest.mock("expo-file-system", () => require("@/lib/test/native-expo-fs"));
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
const imagePicker = jest.requireMock("expo-image-picker") as Record<string, jest.Mock>;

beforeEach(() => {
  resetDisk();
  mockFinish.video = undefined;
});

afterEach(async () => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const state = diskState();
  try {
    expect(state.violations).toEqual([]);
    expect(state.openHandles).toEqual([]);
  } finally {
    cleanupDisk();
  }
});

describe.each([
  { name: "ChatRoom", Screen: ChatRoomScreen, group: false, prefix: "chat" },
  { name: "GroupRoom", Screen: GroupRoomScreen, group: true, prefix: "group" },
])("$name native video metadata removal", ({ Screen, group, prefix }) => {
  async function mount() {
    const id = randomUUID();
    expoRouter.useLocalSearchParams.mockReturnValue({ id, name: "Peer" });
    const vault = new MediaPlaybackVault({ files: createNativeVaultFileAccess() });
    const r = await nativeTransferRig({ group, id, vault });
    const realSync = Object.assign(Object.create(SyncService.prototype), {
      sendGuard: () => undefined,
      mediaTransfer: r.media,
      sendChain: Promise.resolve(),
    }) as SyncService;
    const sync = {
      sendOutgoingMedia: jest.fn((target: string, payload: OutgoingMediaInput) =>
        realSync.sendOutgoingMedia(target, payload)),
      sendGroupOutgoingMedia: jest.fn((target: string, payload: OutgoingMediaInput) =>
        realSync.sendGroupOutgoingMedia(target, payload)),
      sendOutgoing: jest.fn(),
      sendGroupOutgoing: jest.fn(),
      sendReaction: jest.fn(),
      getGroupReceiptAggregate: jest.fn(async () => null),
      markGroupMessagesRead: jest.fn(async () => undefined),
      setReactionAppliedHandler: jest.fn(),
      retryIdentityQuarantine: jest.fn(),
    };
    const sent = group ? sync.sendGroupOutgoingMedia : sync.sendOutgoingMedia;
    const services = mockAppServices({
      draftStore: { get: jest.fn(async () => ""), set: jest.fn(async () => undefined), clear: jest.fn(async () => undefined) } as never,
      messageStore: { listByConversation: jest.fn(async () => []) } as never,
      conversationStore: {
        getById: jest.fn(async () => group ? null : {
          id, peerUserId: r.peerUserId, peerDeviceId: randomUUID(), peerUsername: "peer",
        }),
      } as never,
      attachmentStore: { get: jest.fn(async () => null) } as never,
      syncService: sync as never,
      signalService: {
        getIdentityTrust: jest.fn(async () => ({ keyChanged: false })),
        acceptNewIdentityKey: jest.fn(),
        getSafetyNumber: jest.fn(async () => "12345678901234567890"),
      } as never,
      identityStore: { getLocalIdentity: jest.fn(async () => ({ userId: randomUUID(), deviceId: randomUUID() })) } as never,
      groupStore: { getGroup: jest.fn(async () => ({ id })), touchPreview: jest.fn(), listMembers: jest.fn(async () => []) } as never,
    });
    await renderWithServices(<Screen />, services);
    await screen.findByTestId(prefix + "-composer-input");

    async function submit(source: Source, content: Uint8Array, mimeType = "video/mp4") {
      const uri = seedFile(randomUUID() + (mimeType === "video/webm" ? ".webm" : ".mp4"), content);
      if (source === "recorded") {
        await act(async () => {
          mockFinish.video!({ uri, durationMs: 400 });
        });
      } else {
        const result = {
          canceled: false,
          assets: [{
            uri, fileName: uri.split("/").pop(), mimeType, type: "video",
            duration: 400, width: 64, height: 64, fileSize: content.length,
          }],
        };
        if (source === "camera") {
          imagePicker.getCameraPermissionsAsync.mockResolvedValue({ granted: true, canAskAgain: true, status: "granted" });
          imagePicker.launchCameraAsync.mockResolvedValueOnce(result);
        } else {
          imagePicker.launchImageLibraryAsync.mockResolvedValueOnce(result);
        }
        await fireEvent.press(screen.getByTestId(prefix + "-composer-attach"));
        const option = await screen.findByTestId(prefix + "-attach-" + source);
        await act(async () => {
          await fireEvent.press(option);
        });
      }
      await waitFor(() => expect(sent).toHaveBeenCalledTimes(1));
      const [target, payload] = sent.mock.calls[0] as [string, OutgoingMediaInput];
      expect(target).toBe(id);
      expect(payload).toMatchObject({ uri, kind: "video" });
      await act(async () => {
        await sent.mock.results[0]!.value.catch(() => undefined);
      });
      return uri;
    }
    return { r, vault, submit };
  }

  it.each([
    { source: "recorded", codec: "avc", moovFirst: false },
    { source: "gallery", codec: "avc", moovFirst: true },
    { source: "gallery", codec: "hevc", moovFirst: false },
    { source: "camera", codec: "hevc", moovFirst: true },
  ] as const)("sends a clean $codec video from $source", async ({ source, codec, moovFirst }) => {
    const { r, vault, submit } = await mount();
    const fixture = makeVideo({ codec, moovFirst, co64: codec === "hevc", wideMdat: codec === "hevc" });
    await submit(source, fixture.bytes);

    await waitFor(() => expect(r.signals).toHaveLength(1));
    expect(r.signals[0]!.target).toBe(r.conversationId);
    const clean = r.decrypt();
    expect(await auditMp4(new MemoryRandomAccessFile(clean))).toEqual([]);
    for (const marker of fixture.markers) {
      expect(Buffer.from(fixture.bytes).includes(Buffer.from(marker))).toBe(true);
      expect(Buffer.from(clean).includes(Buffer.from(marker))).toBe(false);
    }
    expect(timingValues(clean).every((v) => v === 0)).toBe(true);
    const row = await r.attachments.get(r.signals[0]!.payload.attachmentId);
    expect(Buffer.from(await vault.readPlaintext(row!))).toEqual(Buffer.from(clean));
    expect(screen.queryByText(METADATA_STRIP_FAILED_TEXT)).toBeNull();
  });

  const failures = [
    { source: "recorded", failure: "truncated MP4" },
    { source: "gallery", failure: "WebM" },
    { source: "gallery", failure: "fragmented MP4" },
    { source: "camera", failure: "truncated MP4" },
    { source: "recorded", failure: "read error" },
    { source: "gallery", failure: "read error" },
  ] as const;

  it.each(failures)("refuses $failure from $source without uploading", async ({ source, failure }) => {
    const { r, submit } = await mount();
    const fixture = makeVideo();
    if (failure === "read error") injectFailure("read", "Injected read failure");
    const bad = failure === "read error"
      ? { bytes: fixture.bytes, mimeType: "video/mp4" }
      : unsupportedVideos(fixture.bytes).find((v) => v.name === failure)!;
    await submit(source, bad.bytes, bad.mimeType);

    expect(await screen.findByText(METADATA_STRIP_FAILED_TEXT)).toBeTruthy();
    expect(r.creates).toEqual([]);
    expect(r.attempts).toEqual([]);
    expect(r.uploadedChunkCount()).toBe(0);
    expect(r.signals).toEqual([]);
  });
});
