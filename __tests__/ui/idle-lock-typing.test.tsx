import { GestureHandlerRootView } from "react-native-gesture-handler";
/**
 * Phase 2 round 5 (typing fix) UI: the REAL AppLockProvider around the REAL ChatRoom and
 * GroupRoom. Typing in the composer is activity for the idle lock (the soft keyboard is not a
 * touch on the app), and the idle lock still fires after real idle time. Fake timers drive both
 * the clock and the idle timer. Each test builds its own services, ids and store.
 */
import React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react-native";

import ChatRoomScreen from "@/app/ChatRoom";
import GroupRoomScreen from "@/app/GroupRoom";
import { AppLockStore } from "@/lib/session/app-lock-store";
import { AppLockProvider, useAppLock } from "@/lib/providers/app-lock-provider";
import { AppServicesProvider } from "@/lib/services/app-services-context";
import { USER_ACTIVITY_THROTTLE_MS } from "@/lib/session/user-activity";
import { mockAppServices, randomId } from "./helpers";

jest.mock("@/lib/providers/app-lock-provider", () => jest.requireActual("@/lib/providers/app-lock-provider"));
jest.mock("expo-secure-store", () => {
  const mem = new Map<string, string>();
  return {
    getItemAsync: jest.fn(async (k: string) => mem.get(k) ?? null),
    setItemAsync: jest.fn(async (k: string, v: string) => void mem.set(k, v)),
    deleteItemAsync: jest.fn(async (k: string) => void mem.delete(k)),
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: 2,
    __reset: () => mem.clear(),
  };
});
jest.mock("@/lib/crypto/init-signal", () => ({ ensureSignalInitialized: jest.fn(async () => undefined) }));

const expoRouter = jest.requireMock("expo-router") as { useLocalSearchParams: jest.Mock };
const IDLE_MS = 120_000;

type Api = ReturnType<typeof useAppLock>;
function Grab({ onApi }: { onApi: (a: Api) => void }) {
  onApi(useAppLock());
  return null;
}

beforeEach(() => {
  (jest.requireMock("expo-secure-store") as { __reset(): void }).__reset();
  jest.useFakeTimers();
  jest.setSystemTime(1_700_000_000_000 + Math.floor(Math.random() * 1e9));
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

function services(conversationId: string) {
  const store = new AppLockStore();
  let open = false;
  const kek = {
    hasKek: jest.fn(async () => true),
    getLockMode: jest.fn(async () => "pin" as const),
    getPassphraseForDb: jest.fn(async () => "pass"),
    clearCachedPassphrase: jest.fn(),
    hasCachedPassphrase: jest.fn(() => false),
    canUseBiometric: jest.fn(async () => false),
    wipeKek: jest.fn(async () => undefined),
  };
  const s = mockAppServices({
    appLockStore: store as never,
    kekManager: kek as never,
    db: { isOpen: jest.fn(() => open), open: jest.fn(async () => void (open = true)), close: jest.fn(async () => void (open = false)), deleteDatabase: jest.fn() } as never,
    draftStore: { get: jest.fn(async () => ""), set: jest.fn(async () => undefined), clear: jest.fn(async () => undefined) } as never,
    messageStore: { listByConversation: jest.fn(async () => []) } as never,
    conversationStore: {
      getById: jest.fn(async () => ({ id: conversationId, peerUserId: randomId("peer"), peerDeviceId: randomId("dev"), peerUsername: "peer" })),
    } as never,
    attachmentStore: { get: jest.fn(async () => null) } as never,
    syncService: {
      start: jest.fn(),
      stop: jest.fn(async () => undefined),
      sendOutgoing: jest.fn(),
      sendOutgoingMedia: jest.fn(),
      sendGroupOutgoing: jest.fn(),
      sendGroupOutgoingMedia: jest.fn(),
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
    groupStore: { getGroup: jest.fn(async () => ({ id: conversationId })), touchPreview: jest.fn(), listMembers: jest.fn(async () => []) } as never,
  });
  return { s, store };
}

const rooms = [
  { name: "ChatRoom (1:1)", Screen: ChatRoomScreen, input: "chat-composer-input" },
  { name: "GroupRoom (group)", Screen: GroupRoomScreen, input: "group-composer-input" },
] as const;

async function openRoom(room: (typeof rooms)[number]) {
  const id = randomId("conv");
  expoRouter.useLocalSearchParams.mockReturnValue({ id, name: "Room" });
  const { s, store } = services(id);
  let api!: Api;
  await render(
    <GestureHandlerRootView style={{ flex: 1 }}><AppServicesProvider value={s}>
      <AppLockProvider>
        <Grab onApi={(a) => void (api = a)} />
        <room.Screen />
      </AppLockProvider>
    </AppServicesProvider></GestureHandlerRootView>,
  );
  await waitFor(() => expect(api).toBeTruthy());
  await act(async () => {
    expect((await api.unlock("12345678")).ok).toBe(true);
  });
  await act(async () => api.setLockPrefs({ idleMs: IDLE_MS }));
  expect(store.isUnlocked).toBe(true);
  await waitFor(() => expect(screen.getByTestId(room.input)).toBeTruthy());
  return { store };
}

const pass = async (ms: number) => await act(async () => void jest.advanceTimersByTime(ms));

describe.each(rooms)("idle lock and typing in the $name composer", (room) => {
  it("typing keeps the idle lock away; it still locks after real idle time", async () => {
    const { store } = await openRoom(room);
    // 100 s idle, then type; another 100 s (200 s since unlock, > 120 s idle limit).
    await pass(100_000);
    await fireEvent.changeText(screen.getByTestId(room.input), `hello ${randomId("t")}`);
    await pass(100_000);
    expect(store.isUnlocked).toBe(true);
    // Keep typing: each throttled report pushes the lock out again.
    for (let i = 0; i < 4; i++) {
      await fireEvent.changeText(screen.getByTestId(room.input), `more ${i}`);
      await pass(60_000);
    }
    expect(store.isUnlocked).toBe(true);
    // Now really idle: just before the limit still open, at the limit locked.
    await pass(IDLE_MS - 60_000 - 1_000);
    expect(store.isUnlocked).toBe(true);
    await pass(2_000);
    expect(store.isUnlocked).toBe(false);
  });

  it("without typing, the idle lock fires at the limit", async () => {
    const { store } = await openRoom(room);
    await pass(IDLE_MS - 1_000);
    expect(store.isUnlocked).toBe(true);
    await pass(2_000);
    expect(store.isUnlocked).toBe(false);
  });

  it("a burst of keystrokes is throttled to one report, and the text still updates", async () => {
    const { store } = await openRoom(room);
    // Use up any throttle window from an earlier test.
    await pass(USER_ACTIVITY_THROTTLE_MS);
    await pass(100_000);
    const input = screen.getByTestId(room.input);
    await fireEvent.changeText(input, "a"); // reported: activity at t=100s+5s
    await pass(USER_ACTIVITY_THROTTLE_MS - 1_000);
    await fireEvent.changeText(screen.getByTestId(room.input), "ab"); // inside the window: not reported
    await waitFor(() => expect(screen.getByTestId(room.input).props.value).toBe("ab"));
    // Lock lands IDLE_MS after the FIRST keystroke, not the second.
    await pass(IDLE_MS - (USER_ACTIVITY_THROTTLE_MS - 1_000) - 500);
    expect(store.isUnlocked).toBe(true);
    await pass(1_000);
    expect(store.isUnlocked).toBe(false);
  });
});
