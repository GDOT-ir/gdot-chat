/**
 * SyncProvider: the identity self-check stays a hard gate before sync starts, and the linked-device
 * refresh no longer runs in the unlock frame: it is deferred (after interactions) and cancelled
 * when the app locks first. Every test builds its own services.
 */
import React, { useState } from "react";
import { Pressable, Text } from "react-native";
import { act, fireEvent, screen, waitFor } from "@testing-library/react-native";

import { SyncProvider } from "@/lib/providers/sync-provider";
import { mockAppServices, mockDeviceLinkService, randomId, renderWithServices } from "./helpers";

const mockLock = { isUnlocked: true, dbReady: true, epoch: 0 };
jest.mock("@/lib/providers/app-lock-provider", () => ({
  useAppLock: () => ({
    isUnlocked: mockLock.isUnlocked,
    dbReady: mockLock.dbReady,
    lockEpoch: mockLock.epoch,
    unlock: jest.fn(async () => ({ ok: true })),
    lock: jest.fn(),
    beginSuppressBackgroundLock: jest.fn(),
    endSuppressBackgroundLock: jest.fn(),
  }),
}));

function Harness() {
  const [, setTick] = useState(0);
  return (
    <>
      <Pressable
        accessibilityLabel="relock"
        onPress={() => {
          mockLock.isUnlocked = false;
          mockLock.dbReady = false;
          mockLock.epoch += 1;
          setTick((n) => n + 1);
        }}
      >
        <Text>relock</Text>
      </Pressable>
      <SyncProvider>
        <Text>child</Text>
      </SyncProvider>
    </>
  );
}

function identity() {
  return {
    userId: randomId("u"),
    deviceId: randomId("d"),
    username: randomId("name"),
    registrationId: 5,
    identityKeyPublic: new Uint8Array(33),
    createdAt: Date.now(),
  };
}

function build(keyReadable: boolean) {
  const order: string[] = [];
  const deviceLinkService = mockDeviceLinkService();
  deviceLinkService.refresh.mockImplementation(async () => {
    order.push("link-refresh");
  });
  const start = jest.fn(async () => {
    order.push("start");
  });
  const stop = jest.fn(async () => undefined);
  const services = mockAppServices({
    syncService: { start, stop } as never,
    deviceLinkService: deviceLinkService as never,
    identityStore: { getLocalIdentity: jest.fn(async () => identity()) } as never,
    cryptoKeyStore: {
      getIdentityPrivateKey: jest.fn(async () => (keyReadable ? new Uint8Array(32).fill(1) : null)),
      forgetCachedIdentityKey: jest.fn(),
    } as never,
  });
  return { services, start, stop, order, deviceLinkService };
}

beforeEach(() => {
  mockLock.isUnlocked = true;
  mockLock.dbReady = true;
  mockLock.epoch = 0;
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe("SyncProvider startup", () => {
  it("starts sync first; the linked-device refresh follows once the UI has settled", async () => {
    const t = build(true);
    await renderWithServices(<Harness />, t.services);
    await waitFor(() => expect(t.start).toHaveBeenCalledTimes(1));
    expect(t.order[0]).toBe("start");
    await waitFor(() => expect(t.deviceLinkService.refresh).toHaveBeenCalledTimes(1));
    expect(t.order).toEqual(["start", "link-refresh"]);
  });

  it("an unreadable identity key keeps sync AND the deferred refresh from ever starting", async () => {
    const t = build(false);
    await renderWithServices(<Harness />, t.services);
    await act(async () => new Promise((r) => setTimeout(r, 50)));
    expect(t.start).not.toHaveBeenCalled();
    expect(t.deviceLinkService.refresh).not.toHaveBeenCalled();
  });

  it("locking before the deferred refresh runs cancels it", async () => {
    const t = build(true);
    await renderWithServices(<Harness />, t.services);
    await waitFor(() => expect(t.start).toHaveBeenCalledTimes(1));
    await fireEvent.press(screen.getByLabelText("relock"));
    await waitFor(() => expect(t.stop).toHaveBeenCalled());
    await act(async () => new Promise((r) => setTimeout(r, 50)));
    expect(t.deviceLinkService.refresh).not.toHaveBeenCalled();
    expect(t.deviceLinkService.reset).toHaveBeenCalled();
  });
});
