/**
 * useLocalProfile: lock-safe and spinner-free on refocus. In-memory only (no disk / module cache):
 * wiped the moment the app locks or the DB closes, never repopulated by a read that started
 * before the lock, refreshes quietly (no `loading` flash) on refocus, counts conversations with a
 * COUNT query instead of hydrating every row. Every test builds its own ids and fake stores.
 */
import React from "react";
import { act, renderHook, waitFor } from "@testing-library/react-native";

import { useLocalProfile } from "@/hooks/use-local-profile";
import { AppServicesProvider } from "@/lib/services/app-services-context";
import type { AppServices } from "@/lib/services/app-services";
import { randomId } from "../ui/helpers";

const mockLock = { isUnlocked: true, dbReady: true };
const mockFocus = { tick: 0 };

jest.mock("@/lib/providers/app-lock-provider", () => ({
  useAppLock: () => ({ isUnlocked: mockLock.isUnlocked, dbReady: mockLock.dbReady }),
}));
jest.mock("@react-navigation/native", () => ({
  ...jest.requireActual("@react-navigation/native"),
  // A focus effect that re-runs on every "refocus" (tick bump) like the real tab navigator does.
  useFocusEffect: (cb: () => void | (() => void)) => {
    const React = require("react");
    const tick = mockFocus.tick;
    React.useEffect(() => cb(), [cb, tick]);
  },
}));
jest.mock("@/hooks/use-profile-prefs", () => ({
  useProfilePrefs: () => ({ displayName: "", bio: "", phoneE164: "", birthday: "" }),
}));

function fixture() {
  const username = randomId("user");
  const identity = {
    userId: randomId("u"),
    deviceId: randomId("d"),
    username,
    registrationId: 7,
    identityKeyPublic: new Uint8Array(33),
    createdAt: Date.now(),
  };
  const getLocalIdentity = jest.fn(async () => identity);
  const count = jest.fn(async () => 3);
  const listAll = jest.fn(async () => {
    throw new Error("listAll must not be used by the profile");
  });
  const services = {
    identityStore: { getLocalIdentity },
    conversationStore: { count, listAll },
    authStore: { getUserId: jest.fn(async () => identity.userId), getDeviceId: jest.fn(async () => identity.deviceId) },
  } as unknown as AppServices;
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <AppServicesProvider value={services}>{children}</AppServicesProvider>
  );
  return { username, identity, getLocalIdentity, count, listAll, wrapper };
}

beforeEach(() => {
  mockLock.isUnlocked = true;
  mockLock.dbReady = true;
  mockFocus.tick = 0;
});

describe("useLocalProfile", () => {
  it("loads the profile and takes the conversation count from count(), not listAll()", async () => {
    const f = fixture();
    let releaseIdentity: () => void = () => undefined;
    f.getLocalIdentity.mockImplementationOnce(() => new Promise((res) => { releaseIdentity = () => res(f.identity); }));
    const { result } = await renderHook(() => useLocalProfile(), { wrapper: f.wrapper });
    expect(result.current.loading).toBe(true);
    await act(async () => { releaseIdentity(); });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.username).toBe(f.username);
    expect(result.current.conversationCount).toBe(3);
    expect(f.count).toHaveBeenCalled();
    expect(f.listAll).not.toHaveBeenCalled();
  });

  it("refocus keeps the loaded profile on screen (never loading: true) while it refreshes quietly", async () => {
    const f = fixture();
    const { result, rerender } = await renderHook(() => useLocalProfile(), { wrapper: f.wrapper });
    await waitFor(() => expect(result.current.loading).toBe(false));
    const callsBefore = f.getLocalIdentity.mock.calls.length;

    let release: () => void = () => undefined;
    f.count.mockImplementationOnce(() => new Promise<number>((resolve) => { release = () => resolve(9); }));
    mockFocus.tick += 1;
    await rerender({});
    await waitFor(() => expect(f.getLocalIdentity.mock.calls.length).toBe(callsBefore + 1));
    // Refresh in flight: the old data is still there and there is no spinner state.
    expect(result.current.loading).toBe(false);
    expect(result.current.username).toBe(f.username);
    expect(result.current.conversationCount).toBe(3);

    await act(async () => release());
    await waitFor(() => expect(result.current.conversationCount).toBe(9));
    expect(result.current.loading).toBe(false);
  });

  it.each([
    ["the app locks", () => { mockLock.isUnlocked = false; }],
    ["the DB closes", () => { mockLock.dbReady = false; }],
  ])("wipes the in-memory profile at once when %s, and reloads after the next unlock", async (_name, lock) => {
    const f = fixture();
    const { result, rerender } = await renderHook(() => useLocalProfile(), { wrapper: f.wrapper });
    await waitFor(() => expect(result.current.username).toBe(f.username));

    lock();
    await rerender({});
    expect(result.current.username).toBe("");
    expect(result.current.userId).toBe("");
    expect(result.current.conversationCount).toBe(0);
    expect(result.current.loading).toBe(true);

    const readsWhileLocked = f.getLocalIdentity.mock.calls.length;
    mockFocus.tick += 1;
    await rerender({});
    expect(f.getLocalIdentity.mock.calls.length).toBe(readsWhileLocked); // no DB read while locked

    mockLock.isUnlocked = true;
    mockLock.dbReady = true;
    await rerender({});
    await waitFor(() => expect(result.current.username).toBe(f.username));
    expect(result.current.loading).toBe(false);
  });

  it("a read that finishes after the lock never repopulates the wiped profile", async () => {
    const f = fixture();
    let finish: () => void = () => undefined;
    f.getLocalIdentity.mockImplementationOnce(
      () => new Promise((resolve) => { finish = () => resolve(f.identity); }),
    );
    const { result, rerender } = await renderHook(() => useLocalProfile(), { wrapper: f.wrapper });
    await waitFor(() => expect(f.getLocalIdentity).toHaveBeenCalled());

    mockLock.isUnlocked = false;
    await rerender({});
    await act(async () => finish());
    expect(result.current.username).toBe("");
    expect(result.current.loading).toBe(true);
  });
});
