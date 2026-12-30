/**
 * "Registration failed: Call to function 'ExpoSQLite.deleteDatabaseAsync' has been rejected …
 * Unable to delete database … that is currently open." Sign out / wipe, then register again on the
 * same phone, with the REAL SqlCipherDatabase over a fake expo-sqlite that models the native
 * reference-counted cache (lib/test/fake-expo-sqlite.ts) and the REAL destructive sign-out
 * (signOutApp / wipeAppAfterFailedPins) + the REAL registration entry (registerUser). Registration
 * is stopped right after its local-database step (the sentinel), which is where the bug threw.
 * Each test builds its own database instance, services, passphrases and ids.
 */
import React from "react";
import { Alert } from "react-native";
import { screen, userEvent, waitFor } from "@testing-library/react-native";

import SetUpAgainScreen from "@/app/setup-again";
import { registerUser } from "@/lib/auth/registration";
import { SqlCipherDatabase } from "@/lib/db/database.native";
import { signOutApp, wipeAppAfterFailedPins } from "@/lib/providers/auth-provider";
import { AppLockStore, appLockStore } from "@/lib/session/app-lock-store";
import { fakeExpoSqlite as fake } from "@/lib/test/fake-expo-sqlite";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

jest.mock("expo-sqlite", () => require("@/lib/test/fake-expo-sqlite").fakeExpoSqlite.module);
jest.mock("@/lib/db/migration-runner", () => ({
  MigrationRunner: class {
    async runMigrations() {}
  },
}));
const mockCurrent: { services: unknown } = { services: null };
jest.mock("@/lib/providers/auth-provider", () => {
  const actual = jest.requireActual("@/lib/providers/auth-provider");
  return {
    ...actual,
    useAuth: () => ({
      isLoading: false,
      isLoggedIn: true,
      refresh: jest.fn(),
      signOut: () => actual.signOutApp(mockCurrent.services),
    }),
  };
});

// registration.ts imports libsignal (WASM, not loadable under jest-expo); only its local-database
// step matters here, so the step after it is a sentinel that stops registration.
jest.mock("@/lib/identity/account-setup", () => ({
  DEFAULT_OTK_COUNT: 50,
  generateDeviceSignalKeys: jest.fn(async () => ({
    identity: { publicKey: new Uint8Array(), privateKey: new Uint8Array([1, 2, 3]) },
    registrationId: 1,
    signedPreKey: undefined,
    oneTimePreKeys: [],
    kyberPreKeys: [],
  })),
  prepareDeviceSigningKey: jest.fn(async () => ({
    dsk: {},
    dskAlias: "test-device-signing-key",
  })),
  // Device assembly happens only after the local database and all key generation finish.
  assemblePreparedDevice: jest.fn(() => {
    throw new Error("STOP_AFTER_LOCAL_DB");
  }),
  createMikAccount: jest.fn(),
  persistNewAccount: jest.fn(),
}));
jest.mock("@/lib/identity/account-recovery", () => ({ recoverMikAccount: jest.fn(), signSelfRemoval: jest.fn(async () => "not-listed") }));
jest.mock("@/lib/auth/challenge-login", () => ({ challengeLogin: jest.fn() }));

const STOP_AFTER_DB = "STOP_AFTER_LOCAL_DB";
function phone() {
  const db = new SqlCipherDatabase();
  const store = new AppLockStore();
  let hasKek = true;
  const kek = {
    hasKek: jest.fn(async () => hasKek),
    wipeKek: jest.fn(async () => void (hasKek = false)),
    createKek: jest.fn(async () => void (hasKek = true)),
    getPassphraseForDb: jest.fn(async () => `pass-${randomId("k")}`),
    clearCachedPassphrase: jest.fn(),
    hasCachedPassphrase: jest.fn(() => false),
  };
  const services = mockAppServices({
    db: db as never,
    appLockStore: store as never,
    kekManager: kek as never,
    authApi: { logout: jest.fn(async () => undefined) } as never,
    authStore: { getRefreshToken: jest.fn(async () => "r.token"), clear: jest.fn(async () => undefined) } as never,
    syncService: { stop: jest.fn(async () => undefined) } as never,
    mediaVault: { wipeAll: jest.fn(async () => undefined) } as never,
    groupSenderKeyService: { resetLocalState: jest.fn() } as never,
  } as never);
  mockCurrent.services = services;
  const deleteSigningKey = jest.fn(async () => undefined);
  return { db, store, kek, services, deleteSigningKey };
}

/** The app's registration entry up to (and including) its local-database step. */
function registerNew(p: ReturnType<typeof phone>, signal?: AbortSignal) {
  return registerUser({
    username: `user_${randomId("u")}`.slice(0, 20),
    recoveryEntropy: new Uint8Array(32),
    deviceName: "Phone",
    authApi: {} as never,
    accountsApi: {} as never,
    crypto: {} as never,
    hardwareKeys: { deleteKey: p.deleteSigningKey } as never,
    authStore: {} as never,
    kekManager: p.kek as never,
    db: p.db,
    identityStore: { getLocalIdentity: jest.fn(async () => null) } as never,
    cryptoKeyStore: {} as never,
    ownIdentityStore: {} as never,
    deviceListStore: {} as never,
    loginOrigin: "gdot-chat",
    appPin: `pin-${randomId("p")}!!`,
    signal,
  });
}

async function openAndUnlock(p: ReturnType<typeof phone>) {
  await p.db.open(`pass-${randomId("k")}`);
  p.store.unlock();
}

let alert: jest.SpyInstance;
let warn: jest.SpyInstance;
beforeEach(() => {
  fake.reset();
  alert = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
  warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => {
  alert.mockRestore();
  warn.mockRestore();
  jest.restoreAllMocks();
});

async function expectRegistrationReachedFreshDb(p: ReturnType<typeof phone>) {
  await expect(registerNew(p)).rejects.toThrow(STOP_AFTER_DB); // not "currently open"
  expect(p.db.isOpen()).toBe(true);
  expect(fake.cache).toHaveLength(1);
  expect(fake.refCount).toBe(1);
  // The new database was keyed with the new passphrase.
  const newPassphrase = await (p.kek.getPassphraseForDb.mock.results.at(-1)!.value as Promise<string>);
  expect(fake.sqlLog.filter((q) => q.startsWith("PRAGMA key")).at(-1)).toBe(`PRAGMA key = '${newPassphrase}'`);
}

describe("Erase and set up again (setup-again screen) → register", () => {
  async function eraseFromScreen() {
    const user = userEvent.setup();
    await renderWithServices(<SetUpAgainScreen />, mockCurrent.services as never);
    await user.press(screen.getByLabelText("Erase and set up again"));
    await user.press(screen.getByLabelText("Delete and log out"));
    await waitFor(() => expect(screen.getByLabelText("Erase and set up again")).toBeTruthy());
  }

  it("clean phone: the sign-out deletes the DB (no failure alert) and registration then succeeds", async () => {
    const p = phone();
    await openAndUnlock(p);
    await eraseFromScreen();
    await waitFor(() => expect(p.kek.wipeKek).toHaveBeenCalled());
    expect(alert).not.toHaveBeenCalled(); // "some local data could not be removed: delete-database"
    expect(fake.cache).toHaveLength(0);
    expect(fake.fileExists).toBe(false);
    expect(p.store.isUnlocked).toBe(false);

    await expectRegistrationReachedFreshDb(p);
  });

  it("leftover native reference (a duplicate instance opened the same file): sign-out and registration still succeed", async () => {
    const p = phone();
    await openAndUnlock(p);
    const duplicate = new SqlCipherDatabase(); // Fast Refresh style second instance, never closed
    await duplicate.open(`pass-${randomId("k")}`);
    expect(fake.refCount).toBe(2);

    await eraseFromScreen();
    await waitFor(() => expect(p.kek.wipeKek).toHaveBeenCalled());
    expect(alert).not.toHaveBeenCalled();
    expect(fake.cache).toHaveLength(0);

    await expectRegistrationReachedFreshDb(p);
  });

  it("orphaned reference with nothing in JS holding it (GC'd wrapper): still succeeds", async () => {
    const p = phone();
    await openAndUnlock(p);
    const orphan = await fake.module.openDatabaseAsync("gdot.db");
    fake.gc(orphan);

    await eraseFromScreen();
    await waitFor(() => expect(p.kek.wipeKek).toHaveBeenCalled());
    expect(alert).not.toHaveBeenCalled();
    await expectRegistrationReachedFreshDb(p);
  });
});

describe("signOutApp (Settings → Log out) → register", () => {
  it("sign-out then register reaches a fresh database", async () => {
    const p = phone();
    await openAndUnlock(p);
    const result = await signOutApp(p.services);
    expect(result.failures).toEqual([]);
    await expectRegistrationReachedFreshDb(p);
  });

  it("a delete that really cannot release the file reports a clear typed failure, and registration says so instead of hanging", async () => {
    const p = phone();
    await openAndUnlock(p);
    fake.cache[0]!.refCount = 10_000;
    const result = await signOutApp(p.services);
    expect(result.failures.map((f) => f.step)).toEqual(["delete-database"]);
    expect(result.failures[0]!.error).toMatch(/Close Gdot Chat completely/);
    await expect(registerNew(p)).rejects.toThrow(/Close Gdot Chat completely/);
  });
});

describe("wrong-PIN wipe (wipeAppAfterFailedPins) → register", () => {
  it("the wipe runs while locked (DB closed), then registration reaches a fresh database", async () => {
    const p = phone();
    await openAndUnlock(p);
    p.store.lock();
    await p.db.close();
    expect(fake.cache).toHaveLength(0);

    const result = await wipeAppAfterFailedPins(p.services);
    expect(result.failures).toEqual([]);
    expect(fake.fileExists).toBe(false);
    await expectRegistrationReachedFreshDb(p);
  });

  it("with a leftover native reference from before the lock, the wipe still deletes and registration succeeds", async () => {
    const p = phone();
    await openAndUnlock(p);
    await new SqlCipherDatabase().open(`pass-${randomId("k")}`); // duplicate instance, leaked
    p.store.lock();
    await p.db.close();
    expect(fake.refCount).toBe(1); // the duplicate's reference survives the lock

    const result = await wipeAppAfterFailedPins(p.services);
    expect(result.failures).toEqual([]);
    expect(fake.cache).toHaveLength(0);
    await expectRegistrationReachedFreshDb(p);
  });
});

describe("registration errors and cancellation after sign-out", () => {
  async function freshPhone() {
    const p = phone();
    await openAndUnlock(p);
    const result = await signOutApp(p.services);
    expect(result.failures).toEqual([]);
    return p;
  }

  it("preserves an immediate database error and cleans up prepared keys", async () => {
    const p = await freshPhone();
    const failure = new Error("database failure " + randomId("db"));
    p.kek.getPassphraseForDb.mockImplementationOnce(() => {
      throw failure;
    });
    const setup = jest.requireMock("@/lib/identity/account-setup") as typeof import("@/lib/identity/account-setup");
    const generate = jest.mocked(setup.generateDeviceSignalKeys);
    generate.mockClear();

    await expect(registerNew(p)).rejects.toBe(failure);
    expect(p.deleteSigningKey).toHaveBeenCalledWith("test-device-signing-key");
    const bundle = await generate.mock.results[0]!.value;
    expect(Array.from(bundle.identity.privateKey)).toEqual([0, 0, 0]);
    await expectRegistrationReachedFreshDb(p);
  });

  it("preserves an immediate key generation error", async () => {
    const p = await freshPhone();
    const failure = new Error("key failure " + randomId("key"));
    const setup = jest.requireMock("@/lib/identity/account-setup") as typeof import("@/lib/identity/account-setup");
    jest.mocked(setup.generateDeviceSignalKeys).mockImplementationOnce(() => {
      throw failure;
    });

    await expect(registerNew(p)).rejects.toBe(failure);
    await expectRegistrationReachedFreshDb(p);
  });

  it.each(["abort", "lock"] as const)("reports cancellation and cleans up when %s interrupts database setup", async (mode) => {
    const p = await freshPhone();
    const controller = new AbortController();
    const original = p.kek.getPassphraseForDb.getMockImplementation()!;
    p.kek.getPassphraseForDb.mockImplementationOnce(async () => {
      if (mode === "abort") controller.abort();
      else appLockStore.lock();
      return original();
    });

    const setup = jest.requireMock("@/lib/identity/account-setup") as typeof import("@/lib/identity/account-setup");
    const generate = jest.mocked(setup.generateDeviceSignalKeys);
    const assemble = jest.mocked(setup.assemblePreparedDevice);
    generate.mockClear();
    assemble.mockClear();

    await expect(registerNew(p, controller.signal)).rejects.toMatchObject({
      name: "AbortError",
      message: "Registration was canceled",
    });
    expect(assemble).not.toHaveBeenCalled();
    expect(p.deleteSigningKey).toHaveBeenCalledWith("test-device-signing-key");
    const bundle = await generate.mock.results[0]!.value;
    expect(Array.from(bundle.identity.privateKey)).toEqual([0, 0, 0]);
  });
});
