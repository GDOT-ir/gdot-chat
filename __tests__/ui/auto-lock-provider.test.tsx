/**
 * Phase 2 round 5 UI: the REAL AppLockProvider (not the usual stub) with a fake AppState and a
 * fake clock: Immediately by default, the timeout matrix, the privacy cover in the app switcher,
 * a PIN unlock that is overtaken by a lock, a background during a PIN unlock, and the Settings
 * choices (persisted, applied at once). KekManager/db are mocks; the decision logic itself is
 * covered by the vitest unit suites. Each test builds its own services and store.
 */
import React, { useEffect } from "react";
import { AppState, Text } from "react-native";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react-native";

import { AppLockCard } from "@/components/identity/app-lock-card";
import { AppLockStore } from "@/lib/session/app-lock-store";
import { loadLockPrefs, defaultLockPrefs } from "@/lib/session/lock-prefs";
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
  now = 10_000_000 + Math.floor(Math.random() * 1e6);
  jest.spyOn(Date, "now").mockImplementation(() => now);
  jest.spyOn(AppState, "addEventListener").mockImplementation(((_: string, h: (s: string) => void) => {
    handlers.add(h);
    return { remove: () => void handlers.delete(h) };
  }) as never);
});
afterEach(() => jest.restoreAllMocks());

const send = (state: string) =>
  act(async () => {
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
  const ui = render(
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

describe("real AppLockProvider: auto-lock", () => {
  it("default is Immediately: going to the background locks, coming back stays locked", async () => {
    const m = await unlockedApp();
    await send("background");
    expect(m.store.isUnlocked).toBe(false);
    expect(m.kek.clearCachedPassphrase).toHaveBeenCalled();
    await send("active");
    expect(m.store.isUnlocked).toBe(false);
    await waitFor(() => expect(m.api.isUnlocked).toBe(false));
  });

  it("inactive alone does not lock", async () => {
    const m = await unlockedApp();
    await send("inactive");
    await send("active");
    expect(m.store.isUnlocked).toBe(true);
  });

  it("with 1 minute chosen: open at 59 s, locked at 60 s; the choice is saved", async () => {
    const m = await unlockedApp();
    await act(async () => m.api.setLockPrefs({ timeoutMs: 60_000 }));
    expect((await loadLockPrefs(defaultLockPrefs("android"))).timeoutMs).toBe(60_000);
    await send("background");
    expect(m.store.isUnlocked).toBe(true);
    now += 59_000;
    await send("active");
    expect(m.store.isUnlocked).toBe(true);
    await send("background");
    now += 60_000;
    await send("active");
    expect(m.store.isUnlocked).toBe(false);
  });

  it("a PIN unlock that is overtaken by a lock is thrown away (no unlocked state, DB closed)", async () => {
    const m = await mount();
    let release!: () => void;
    (m.services.kekManager.getPassphraseForDb as jest.Mock).mockImplementation(async () => {
      await new Promise<void>((r) => (release = r));
      return "pass";
    });
    let result: Awaited<ReturnType<Api["unlock"]>> | null = null;
    await act(async () => {
      const p = m.api.unlock("12345678").then((r) => (result = r));
      await waitFor(() => expect(release).toBeDefined());
      m.store.lock(); // something locks the app while the PIN is being checked
      release();
      await p;
    });
    expect(result).toMatchObject({ ok: false, code: "USER_CANCEL" });
    expect(m.store.isUnlocked).toBe(false);
    expect(m.api.isUnlocked).toBe(false);
    expect(m.api.dbReady).toBe(false);
    expect(m.services.db.close).toHaveBeenCalled();
  });

  it("leaving the app during a PIN unlock locks again on return (Immediately)", async () => {
    const m = await mount();
    let release!: () => void;
    (m.services.kekManager.getPassphraseForDb as jest.Mock).mockImplementation(async () => {
      await new Promise<void>((r) => (release = r));
      return "pass";
    });
    let result: Awaited<ReturnType<Api["unlock"]>> | null = null;
    await act(async () => {
      const p = m.api.unlock("12345678").then((r) => (result = r));
      await waitFor(() => expect(release).toBeDefined());
      appStateHandler.current("background");
      release();
      await p;
    });
    expect(result).toMatchObject({ ok: false, code: "USER_CANCEL" });
    expect(m.store.isUnlocked).toBe(false);
  });

  it("a fingerprint unlock (OS sheet) is not locked by the sheet sending the app to the background", async () => {
    const m = await mount();
    let release!: () => void;
    (m.services.kekManager.getPassphraseForDb as jest.Mock).mockImplementation(async () => {
      await new Promise<void>((r) => (release = r));
      return "pass";
    });
    let result: Awaited<ReturnType<Api["unlock"]>> | null = null;
    await act(async () => {
      const p = m.api.unlock().then((r) => (result = r));
      await waitFor(() => expect(release).toBeDefined());
      appStateHandler.current("background");
      appStateHandler.current("active");
      release();
      await p;
    });
    expect(result).toMatchObject({ ok: true });
    expect(m.store.isUnlocked).toBe(true);
  });
});

describe("real AppLockProvider: privacy cover and settings", () => {
  it("covers the app while it is not active (default on); removed when active again", async () => {
    const m = await unlockedApp();
    expect(screen.queryByTestId("privacy-cover", { hidden: true })).toBeNull();
    await send("inactive");
    expect(screen.getByTestId("privacy-cover", { hidden: true })).toBeTruthy();
    await send("active");
    expect(screen.queryByTestId("privacy-cover", { hidden: true })).toBeNull();
    await send("background");
    expect(screen.getByTestId("privacy-cover", { hidden: true })).toBeTruthy();
    void m;
  });

  it("with 'Hide content in app switcher' off there is no cover", async () => {
    const m = await unlockedApp();
    await act(async () => m.api.setLockPrefs({ hideInSwitcher: false }));
    await send("inactive");
    expect(screen.queryByTestId("privacy-cover", { hidden: true })).toBeNull();
  });

  it("Settings card: timeout and idle chips and the two switches change and save the settings", async () => {
    const store = new AppLockStore();
    const services = mockAppServices({ appLockStore: store as never });
    render(
      <AppServicesProvider value={services}>
        <AppLockProvider>
          <AppLockCard />
        </AppLockProvider>
      </AppServicesProvider>,
    );
    expect((await screen.findByTestId("auto-lock-timeout-0")).props.accessibilityState).toMatchObject({ selected: true });
    expect(screen.getByTestId("auto-lock-idle-0").props.accessibilityState).toMatchObject({ selected: true });
    expect(screen.queryByTestId("auto-lock-timeout-3600000")).toBeNull(); // no "never"
    fireEvent.press(screen.getByTestId("auto-lock-timeout-300000"));
    fireEvent.press(screen.getByTestId("auto-lock-idle-120000"));
    fireEvent(screen.getByTestId("privacy-switcher-switch"), "valueChange", false);
    fireEvent(screen.getByTestId("privacy-screenshots-switch"), "valueChange", false);
    await waitFor(async () =>
      expect(await loadLockPrefs(defaultLockPrefs("android"))).toEqual({ timeoutMs: 300_000, idleMs: 120_000, hideInSwitcher: false, screenSecurity: false }),
    );
    expect(screen.getByTestId("auto-lock-timeout-300000").props.accessibilityState).toMatchObject({ selected: true });
  });
});
