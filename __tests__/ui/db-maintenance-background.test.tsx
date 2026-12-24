/**
 * PERF-16 UI: the REAL AppLockProvider triggers throttled DB maintenance when the app leaves the
 * foreground while unlocked and the DB is open, without interfering with auto-lock. Each test
 * builds its own services, store and fake DB.
 */
import React, { useEffect } from "react";
import { AppState, Text } from "react-native";
import { act, render, waitFor } from "@testing-library/react-native";

import { runDbMaintenance } from "@/lib/db/db-maintenance";
import { AppLockStore } from "@/lib/session/app-lock-store";
import { AppLockProvider, useAppLock } from "@/lib/providers/app-lock-provider";
import { AppServicesProvider } from "@/lib/services/app-services-context";
import { mockAppServices } from "./helpers";

jest.mock("@/lib/providers/app-lock-provider", () => jest.requireActual("@/lib/providers/app-lock-provider"));
jest.mock("@/lib/db/db-maintenance", () => ({
  runDbMaintenance: jest.fn(async () => ({ ranWalCheckpoint: true, ranFtsOptimize: true })),
}));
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

const maintenance = runDbMaintenance as jest.MockedFunction<typeof runDbMaintenance>;

type Api = ReturnType<typeof useAppLock>;
function Probe({ onReady }: { onReady: (a: Api) => void }) {
  const api = useAppLock();
  useEffect(() => {
    onReady(api);
  }, [api, onReady]);
  return <Text>probe</Text>;
}

const handlers = new Set<(s: string) => void>();
const send = async (state: string) =>
  await act(async () => {
    handlers.forEach((h) => h(state));
  });

beforeEach(() => {
  (jest.requireMock("expo-secure-store") as { __reset(): void }).__reset();
  handlers.clear();
  maintenance.mockClear();
  jest.spyOn(AppState, "addEventListener").mockImplementation(((_: string, h: (s: string) => void) => {
    handlers.add(h);
    return { remove: () => void handlers.delete(h) };
  }) as never);
});
afterEach(() => jest.restoreAllMocks());

async function mount() {
  const store = new AppLockStore();
  let open = false;
  const db = {
    isOpen: jest.fn(() => open),
    open: jest.fn(async () => void (open = true)),
    close: jest.fn(async () => void (open = false)),
    deleteDatabase: jest.fn(),
    run: jest.fn(),
    getFirst: jest.fn(),
  };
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
    db: db as never,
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
  await waitFor(() => expect(handlers.size).toBeGreaterThan(0));
  return { store, db, ui, get api() { return api; } };
}

async function unlockedApp() {
  const m = await mount();
  await act(async () => {
    expect((await m.api.unlock("12345678")).ok).toBe(true);
  });
  expect(m.store.isUnlocked).toBe(true);
  maintenance.mockClear();
  return m;
}

describe("AppLockProvider: PERF-16 background DB maintenance", () => {
  it("runs maintenance on active -> inactive while unlocked, once per leave (not again on inactive -> background)", async () => {
    const m = await unlockedApp();
    await act(async () => m.api.setLockPrefs({ timeoutMs: 60_000 }));
    await send("inactive");
    expect(maintenance).toHaveBeenCalledTimes(1);
    expect(maintenance).toHaveBeenCalledWith(m.db);
    await send("background");
    expect(maintenance).toHaveBeenCalledTimes(1);
    await send("active");
    expect(maintenance).toHaveBeenCalledTimes(1);
    await send("background");
    expect(maintenance).toHaveBeenCalledTimes(2);
  });

  it("does not run while the app is locked", async () => {
    const m = await mount();
    expect(m.store.isUnlocked).toBe(false);
    await send("inactive");
    await send("background");
    expect(maintenance).not.toHaveBeenCalled();
  });

  it("Immediately auto-lock still locks on background; maintenance is fire-and-forget and never blocks it", async () => {
    const m = await unlockedApp();
    // Maintenance that never settles must not hold up the lock.
    maintenance.mockImplementationOnce(() => new Promise(() => undefined));
    await send("background");
    expect(maintenance).toHaveBeenCalledTimes(1);
    expect(m.store.isUnlocked).toBe(false);
    await waitFor(() => expect(m.db.close).toHaveBeenCalled());
  });

  it("a rejecting maintenance promise never causes an unhandled error or affects locking", async () => {
    const m = await unlockedApp();
    maintenance.mockImplementationOnce(() => Promise.reject(new Error("database is locked")));
    await send("background");
    expect(m.store.isUnlocked).toBe(false);
    await send("active");
    expect(m.store.isUnlocked).toBe(false);
  });

  it("stops listening after unmount", async () => {
    const m = await unlockedApp();
    await act(async () => m.api.setLockPrefs({ timeoutMs: 60_000 }));
    await m.ui.unmount();
    expect(handlers.size).toBe(0);
    await send("background");
    expect(maintenance).not.toHaveBeenCalled();
  });
});
