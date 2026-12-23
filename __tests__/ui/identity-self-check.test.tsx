/**
 * GC-17 UI: on every unlock SyncProvider checks that a registered phone still has a readable
 * identity key. NULL / unreadable key → the "set this phone up again" screen, and sync (with its
 * pre-key replenish) never starts. The screen's only action is the confirmed destructive sign-out
 * (same flow as Settings → Log out). Each test builds its own services and identity fixtures.
 */
import React, { useState } from "react";
import { Alert, Pressable, Text } from "react-native";
import { act, fireEvent, render, screen, userEvent, waitFor } from "@testing-library/react-native";

import SetUpAgainScreen, { SET_UP_AGAIN_TITLE } from "@/app/setup-again";
import { DbLockedError } from "@/lib/db/db-errors";
import { IdentityKeyUnavailableError } from "@/lib/identity/identity-key-protector";
import { SET_UP_AGAIN_ROUTE, SyncProvider } from "@/lib/providers/sync-provider";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

const mockLockState = { isUnlocked: true, dbReady: true, epoch: 0 };
jest.mock("@/lib/providers/app-lock-provider", () => ({
  useAppLock: () => ({
    isUnlocked: mockLockState.isUnlocked,
    dbReady: mockLockState.dbReady,
    lockEpoch: mockLockState.epoch,
    unlock: jest.fn(async () => ({ ok: true })),
    lock: jest.fn(),
    beginSuppressBackgroundLock: jest.fn(),
    endSuppressBackgroundLock: jest.fn(),
  }),
}));
const mockSignOut = jest.fn();
jest.mock("@/lib/providers/auth-provider", () => ({
  useAuth: () => ({ isLoading: false, isLoggedIn: true, refresh: jest.fn(), signOut: (...a: unknown[]) => mockSignOut(...a) }),
}));

const expoRouter = jest.requireMock("expo-router") as { router: { replace: jest.Mock } };

function identity() {
  return {
    userId: randomId("u"),
    deviceId: randomId("d"),
    username: randomId("name"),
    registrationId: 1 + Math.floor(Math.random() * 16000),
    identityKeyPublic: new Uint8Array(33),
    createdAt: Date.now(),
  };
}

function servicesWith(opts: { local: unknown; key: () => Promise<Uint8Array | null> }) {
  const start = jest.fn(async () => undefined);
  const stop = jest.fn(async () => undefined);
  const getIdentityPrivateKey = jest.fn(opts.key);
  const services = mockAppServices({
    syncService: { start, stop } as never,
    identityStore: { getLocalIdentity: jest.fn(async () => opts.local) } as never,
    cryptoKeyStore: { getIdentityPrivateKey, forgetCachedIdentityKey: jest.fn() } as never,
  });
  return { services, start, stop, getIdentityPrivateKey };
}

function Harness() {
  const [, setTick] = useState(0);
  const flip = (unlocked: boolean) => {
    mockLockState.isUnlocked = unlocked;
    mockLockState.dbReady = unlocked;
    mockLockState.epoch += 1;
    setTick((n) => n + 1);
  };
  return (
    <>
      <Pressable accessibilityLabel="relock" onPress={() => flip(false)}>
        <Text>relock</Text>
      </Pressable>
      <Pressable accessibilityLabel="reunlock" onPress={() => flip(true)}>
        <Text>reunlock</Text>
      </Pressable>
      <SyncProvider>
        <Text>child</Text>
      </SyncProvider>
    </>
  );
}

let warn: jest.SpyInstance;
beforeEach(() => {
  mockLockState.isUnlocked = true;
  mockLockState.dbReady = true;
  mockLockState.epoch = 0;
  expoRouter.router.replace.mockClear();
  mockSignOut.mockReset();
  warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => warn.mockRestore());

const setUpAgainCalls = () => expoRouter.router.replace.mock.calls.filter(([r]) => r === SET_UP_AGAIN_ROUTE).length;

describe("SyncProvider identity self-check (GC-17)", () => {
  it("healthy phone (identity + key): sync starts, no redirect", async () => {
    const t = servicesWith({ local: identity(), key: async () => new Uint8Array(32).fill(7) });
    await renderWithServices(<Harness />, t.services);
    await waitFor(() => expect(t.start).toHaveBeenCalledTimes(1));
    expect(setUpAgainCalls()).toBe(0);
  });

  it("not registered yet (no identity row): sync starts as before, the key is not even read", async () => {
    const t = servicesWith({ local: null, key: async () => null });
    await renderWithServices(<Harness />, t.services);
    await waitFor(() => expect(t.start).toHaveBeenCalledTimes(1));
    expect(t.getIdentityPrivateKey).not.toHaveBeenCalled();
    expect(setUpAgainCalls()).toBe(0);
  });

  it("NULL identity key: set-up-again screen, sync (pre-key replenish) never starts, re-checked on every unlock", async () => {
    const t = servicesWith({ local: identity(), key: async () => null });
    await renderWithServices(<Harness />, t.services);
    await waitFor(() => expect(setUpAgainCalls()).toBe(1));
    expect(t.start).not.toHaveBeenCalled();

    await fireEvent.press(screen.getByLabelText("relock"));
    await fireEvent.press(screen.getByLabelText("reunlock"));
    await waitFor(() => expect(setUpAgainCalls()).toBe(2));
    expect(t.getIdentityPrivateKey).toHaveBeenCalledTimes(2);
    expect(t.start).not.toHaveBeenCalled();
    // One line per unlock — not the replenish retry spam.
    expect(warn.mock.calls.filter(([m]) => /identity self-check failed/.test(String(m)))).toHaveLength(2);
  });

  it("unreadable identity key (hardware key gone): set-up-again screen, no sync", async () => {
    const t = servicesWith({
      local: identity(),
      key: async () => {
        throw new IdentityKeyUnavailableError("KEY_INVALIDATED");
      },
    });
    await renderWithServices(<Harness />, t.services);
    await waitFor(() => expect(setUpAgainCalls()).toBe(1));
    expect(t.start).not.toHaveBeenCalled();
  });

  it("DB locked while checking: neither starts nor redirects (the next unlock checks again)", async () => {
    const t = servicesWith({
      local: identity(),
      key: async () => {
        throw new DbLockedError();
      },
    });
    await renderWithServices(<Harness />, t.services);
    await waitFor(() => expect(t.getIdentityPrivateKey).toHaveBeenCalled());
    await act(async () => undefined);
    expect(t.start).not.toHaveBeenCalled();
    expect(setUpAgainCalls()).toBe(0);
  });

  it("a lock while the check is running: the late healthy result does not start sync", async () => {
    let release!: (k: Uint8Array) => void;
    const t = servicesWith({ local: identity(), key: () => new Promise<Uint8Array>((r) => (release = r)) });
    await renderWithServices(<Harness />, t.services);
    await waitFor(() => expect(t.getIdentityPrivateKey).toHaveBeenCalled());
    await fireEvent.press(screen.getByLabelText("relock"));
    await act(async () => release(new Uint8Array(32).fill(1)));
    expect(t.start).not.toHaveBeenCalled();
    expect(t.stop).not.toHaveBeenCalled();
  });
});

describe("Set-up-again screen (GC-17)", () => {
  it("explains the problem and only signs out after the destructive-logout confirmation", async () => {
    mockSignOut.mockResolvedValue({ server: "revoked", failures: [] });
    const user = userEvent.setup();
    await render(<SetUpAgainScreen />);
    expect(screen.getByText(SET_UP_AGAIN_TITLE)).toBeTruthy();
    expect(screen.getByText(/encryption key is missing/)).toBeTruthy();

    await user.press(screen.getByLabelText("Erase and set up again"));
    expect(screen.getByText(/All messages on this phone will be deleted/)).toBeTruthy();
    await user.press(screen.getByLabelText("Cancel"));
    expect(mockSignOut).not.toHaveBeenCalled();

    await user.press(screen.getByLabelText("Erase and set up again"));
    await user.press(screen.getByLabelText("Delete and log out"));
    await waitFor(() => expect(mockSignOut).toHaveBeenCalledTimes(1));
  });

  it("a failed sign-out tells the user to try again", async () => {
    mockSignOut.mockRejectedValue(new Error("offline"));
    const alert = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
    try {
      const user = userEvent.setup();
      await render(<SetUpAgainScreen />);
      await user.press(screen.getByLabelText("Erase and set up again"));
      await user.press(screen.getByLabelText("Delete and log out"));
      await waitFor(() => expect(alert).toHaveBeenCalledWith("Log out", "Could not sign out. Try again."));
    } finally {
      alert.mockRestore();
    }
  });
});
