/** Exercises PIR lifecycle through the real AppLockProvider with isolated per-test services. */
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, render, waitFor } from "@testing-library/react-native";
import { getPirStatusRuntime, usePirStatusStore } from "@/stores/pir-status-store";
import React, { useEffect } from "react";
import { AppState, Text } from "react-native";

import { AppLockStore } from "@/lib/session/app-lock-store";
import { AppLockProvider, useAppLock } from "@/lib/providers/app-lock-provider";
import { AppServicesProvider } from "@/lib/services/app-services-context";
import { mockAppServices } from "./helpers";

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

type Api = ReturnType<typeof useAppLock>;
function Probe({ onReady }: { onReady: (a: Api) => void }) {
  const api = useAppLock();
  useEffect(() => {
    onReady(api);
  }, [api, onReady]);
  return <Text>probe</Text>;
}

const handlers = new Set<(s: string) => void>();
/** Fires every AppState listener, like the OS would. */
const appStateHandler = { current: (s: string) => handlers.forEach((h) => h(s)), isSet: () => handlers.size > 0 };
let now = 0;
beforeEach(() => {
  (jest.requireMock("expo-secure-store") as { __reset(): void }).__reset();
  handlers.clear();
  usePirStatusStore.getState().handleLock();
  void getPirStatusRuntime().lifecycle.handleAppStateChange("active");  usePirStatusStore.getState().setVisibility("contacts");
  now = 10_000_000 + Math.floor(Math.random() * 1e6);
  jest.spyOn(Date, "now").mockImplementation(() => now);
  jest.spyOn(AppState, "addEventListener").mockImplementation(((_: string, h: (s: string) => void) => {
    handlers.add(h);
    return { remove: () => void handlers.delete(h) };
  }) as never);
});
afterEach(() => jest.restoreAllMocks());

const send = async (state: string) =>
  await act(async () => {
    try {
      appStateHandler.current(state);
    } catch (e) {
      console.log("HANDLER ERROR", e);
    }
  });

async function mount() {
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
  const services = mockAppServices({
    appLockStore: store as never,
    kekManager: kek as never,
    db: { isOpen: jest.fn(() => open), open: jest.fn(async () => void (open = true)), close: jest.fn(async () => void (open = false)), deleteDatabase: jest.fn() } as never,
    syncService: { start: jest.fn(), stop: jest.fn(async () => undefined) } as never,
  });
  let api!: Api;
  const ui = await render(
    <AppServicesProvider value={services}>
      <AppLockProvider>
        <Probe onReady={(a) => void (api = a)} />
      </AppLockProvider>
    </AppServicesProvider>,
  );
  await waitFor(() => expect(api).toBeTruthy());
  await waitFor(() => expect(appStateHandler.isSet()).toBe(true));
  return { store, kek, services, ui, get api() { return api; } };
}

async function unlockedApp() {
  const m = await mount();
  await act(async () => {
    expect((await m.api.unlock("12345678")).ok).toBe(true);
  });
  expect(m.store.isUnlocked).toBe(true);
  return m;
}


const fixtureStatus = () => ({
  contactId: "fixture-contact",
  online: true,
  lastActiveBucketUnixS: 1_767_100_500,
  fetchedAtMs: Date.now(),
});

describe("PIR lifecycle through the real AppLockProvider", () => {
  it("is included in the root app layout", () => {
    const layout = readFileSync(path.resolve(__dirname, "../../app/_layout.tsx"), "utf8");
    expect(layout).toMatch(/import \{ AppLockProvider \} from "@\/lib\/providers\/app-lock-provider"/);
    expect(layout).toMatch(/<AppLockProvider>[\s\S]*<\/AppLockProvider>/);
  });

  it("starts locked, enables on unlock, pauses in background, resumes, and clears on lock", async () => {
    const runtime = getPirStatusRuntime();
    const pir = () => usePirStatusStore.getState();
    const m = await mount();
    try {
      expect(m.api.isUnlocked).toBe(false);
      expect(runtime.lifecycle.canPoll()).toBe(false);
      await act(async () => pir().recordStatus(fixtureStatus()));
      expect(pir().liveByContact).toEqual({});

      await act(async () => {
        expect((await m.api.unlock("12345678")).ok).toBe(true);
      });
      await waitFor(() => expect(runtime.lifecycle.canPoll()).toBe(true));
      await act(async () => m.api.setLockPrefs({ timeoutMs: 60_000 }));
      await act(async () => pir().recordStatus(fixtureStatus()));
      expect(pir().liveByContact["fixture-contact"]?.online).toBe(true);

      await send("background");
      expect(m.api.isUnlocked).toBe(true);
      expect(runtime.lifecycle.canPoll()).toBe(false);
      expect(pir().liveByContact).toEqual({});
      expect(runtime.state.getLiveStatus("fixture-contact")).toBeNull();

      await send("active");
      expect(runtime.lifecycle.canPoll()).toBe(true);
      await act(async () => pir().recordStatus(fixtureStatus()));
      expect(pir().liveByContact["fixture-contact"]?.online).toBe(true);

      await act(() => m.api.lock());
      await waitFor(() => expect(m.api.isUnlocked).toBe(false));
      expect(runtime.lifecycle.isLocked()).toBe(true);
      expect(runtime.lifecycle.canPoll()).toBe(false);
      expect(pir().liveByContact).toEqual({});

      await send("background");
      await send("active");
      expect(runtime.lifecycle.canPoll()).toBe(false);

      await act(async () => {
        expect((await m.api.unlock("12345678")).ok).toBe(true);
      });
      await waitFor(() => expect(runtime.lifecycle.canPoll()).toBe(true));
    } finally {
      await m.ui.unmount();
    }
  });

  it("clears status when default immediate lock occurs on backgrounding", async () => {
    const m = await unlockedApp();
    try {
      await act(async () => usePirStatusStore.getState().recordStatus(fixtureStatus()));
      expect(usePirStatusStore.getState().liveByContact["fixture-contact"]?.online).toBe(true);
      await send("background");
      await waitFor(() => expect(m.api.isUnlocked).toBe(false));
      expect(getPirStatusRuntime().lifecycle.canPoll()).toBe(false);
      expect(usePirStatusStore.getState().liveByContact).toEqual({});
      await send("active");
      expect(getPirStatusRuntime().lifecycle.canPoll()).toBe(false);
    } finally {
      await m.ui.unmount();
    }
  });
});
