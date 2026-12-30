/**
 * TEST-FIRST real-app-path verification for PIR Online Status (Option C2+):
 * Exercises the real AppLockProvider + AppServicesProvider + OnlineStatusPrivacyCard + PirStatusService
 * + persisted useSettingsStore.onlineStatusVisibility + real profile-key provider (no fixed test key).
 */
import React, { useEffect } from "react";
import { AppState, Text } from "react-native";
import { act, fireEvent, render, waitFor } from "@testing-library/react-native";
import { OnlineStatusPrivacyCard } from "@/components/privacy/online-status-privacy-card";
import { RoomHeaderOptions } from "@/components/chat/room-header";
import { bytesToBase64 } from "@/lib/crypto/encoding";
import { MemoryPirStatusStore } from "@/lib/db/pir-status-store";
import { PROFILE_CONTROL_TYPE, serializeProfileControl } from "@/lib/protocol/profile-payload";
import { createPirStatusKeyProvider, PirStatusDistributionManager } from "@/lib/status/pir-status-distribution";
import { AppLockProvider, useAppLock } from "@/lib/providers/app-lock-provider";
import { AppServicesProvider } from "@/lib/services/app-services-context";
import { AppLockStore } from "@/lib/session/app-lock-store";
import { PirStatusService } from "@/lib/status/pir-status-service";
import { createProfilePhotoStatusKeyProvider } from "@/lib/status/pir-status-lifecycle";
import { PIR_STATUS_POLL_INTERVAL_MS, type PirStatusMeta } from "@/lib/status/pir-status-types";
import type { PirNativeCryptoAdapter, PirTransportAdapter } from "@/lib/status/pir-status-client";
import { usePirContactStatus, usePirGroupOnlineStatus, usePirStatusStore } from "@/stores/pir-status-store";
import { useSettingsStore } from "@/stores/settings-store";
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
  useEffect(() => { onReady(api); }, [api, onReady]);
  return <Text>probe</Text>;
}

const handlers = new Set<(s: string) => void>();
const fireAppState = async (s: string) => {
  await act(async () => { handlers.forEach((h) => h(s)); });
};

function makeFakeDeps(ownKey: Uint8Array | null, peerKey: Uint8Array | null) {
  let nextHandle = 1;
  const crypto: PirNativeCryptoAdapter = {
    createSession: jest.fn(async () => ({ sessionHandle: nextHandle++, yBodyBase64: "YBODY_54KB" })),
    buildRegisteredQuery: jest.fn((_h, _n, idx) => `REG:${idx}`),
    buildStatelessQuery: jest.fn((_h, _n, idx) => `SL:${idx}`),
    extractSlot: jest.fn((_h, r) => `SLOT:${r}`),
    encryptSlot: jest.fn(() => "ENC_SLOT_32B"),
    decryptSlot: jest.fn(() => ({ online: true, lastActiveBucketUnixS: 1_767_100_500 })),
    freeSession: jest.fn(),
  };
  const transport: PirTransportAdapter = {
    getMeta: jest.fn(async (): Promise<PirStatusMeta> => ({ mode: "pir", packing: "c2plus", numSlots: 100_000, entrySize: 32, ringDim: 2048, shardSizeBytes: 65536, numShards: 50, snapshotEpoch: 1, wSeedHex: "aa".repeat(32), mySlotIndex: 42 })),
    registerSessionKey: jest.fn(async () => {}),
    evictSessionKey: jest.fn(async () => {}),
    putSlot: jest.fn(async () => {}),
    deleteSlot: jest.fn(async () => {}),
    queryHomeRegistered: jest.fn(async (q) => ({ status: 200, responseBase64: `RESP:${q}` })),
    queryFederatedStateless: jest.fn(async (_d, q) => ({ status: 200, responseBase64: `FRESP:${q}` })),
  };
  const keys = createProfilePhotoStatusKeyProvider({
    getOwn: async () => ({ profileKey: ownKey } as never),
    getPeer: async (id) => (id === "alice" ? ({ profileKey: peerKey } as never) : null),
  });
  const getContacts = jest.fn(() => [{ contactId: "alice", slotIndex: 7 }]);
  return { crypto, transport, keys, getContacts };
}

describe("PIR Online Status real app-path wiring (AppLockProvider + PirStatusService)", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    (jest.requireMock("expo-secure-store") as { __reset(): void }).__reset();
    handlers.clear();
    useSettingsStore.getState().resetTogglesToDefaults();
    usePirStatusStore.getState().handleLock();
    jest.spyOn(AppState, "addEventListener").mockImplementation(((_: string, h: (s: string) => void) => {
      handlers.add(h);
      return { remove: () => void handlers.delete(h) };
    }) as never);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  async function mountWithService(service: PirStatusService, withCard = false) {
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
      pirStatusService: service as never,
    });
    let api!: Api;
    const ui = await render(
      <AppServicesProvider value={services}>
        <AppLockProvider>
          <Probe onReady={(a) => void (api = a)} />
          {withCard ? <OnlineStatusPrivacyCard /> : null}
        </AppLockProvider>
      </AppServicesProvider>,
    );
    await waitFor(() => expect(api).toBeTruthy());
    return { ui, store, get api() { return api; } };
  }

  it("unlock+foreground creates session key, registers y_body, publishes own slot with real key, sweeps every 60s into store, and tears down on background/lock", async () => {
    const ownKey = new Uint8Array(32).fill(0x31);
    const peerKey = new Uint8Array(32).fill(0x42);
    const { crypto, transport, keys, getContacts } = makeFakeDeps(ownKey, peerKey);
    const service = new PirStatusService({ crypto, transport, keys, getContacts });
    usePirStatusStore.getState().setVisibility("contacts");
    const m = await mountWithService(service);
    try {
      await act(async () => { expect((await m.api.unlock("12345678")).ok).toBe(true); });
      await act(async () => { await m.api.setLockPrefs({ timeoutMs: 300_000 }); });
      await waitFor(() => expect(transport.registerSessionKey).toHaveBeenCalledTimes(1));
      expect(crypto.createSession).toHaveBeenCalledTimes(1);
      expect(crypto.encryptSlot).toHaveBeenCalledWith(ownKey, 42, true, expect.any(Number));
      expect(transport.putSlot).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(usePirStatusStore.getState().liveByContact["alice"]?.online).toBe(true));

      // 60s foreground interval triggers another sweep + publish
      await act(async () => { jest.advanceTimersByTime(PIR_STATUS_POLL_INTERVAL_MS); });
      await waitFor(() => expect(transport.queryHomeRegistered).toHaveBeenCalledTimes(2));
      expect(transport.putSlot).toHaveBeenCalledTimes(2);

      // Background stops polling and DELETEs session key
      await fireAppState("background");
      await waitFor(() => expect(transport.evictSessionKey).toHaveBeenCalledTimes(1));
      expect(crypto.freeSession).toHaveBeenCalledWith(1);
      expect(usePirStatusStore.getState().liveByContact).toEqual({});
      await act(async () => { jest.advanceTimersByTime(PIR_STATUS_POLL_INTERVAL_MS * 2); });
      expect(transport.queryHomeRegistered).toHaveBeenCalledTimes(2);

      // Foreground rotates session key (creates a brand-new key #2)
      await fireAppState("active");
      await waitFor(() => expect(crypto.createSession).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(transport.registerSessionKey).toHaveBeenCalledTimes(2));

      // Lock stops polling and evicts session key
      await act(() => m.api.lock());
      await waitFor(() => expect(transport.evictSessionKey).toHaveBeenCalledTimes(2));
      expect(crypto.freeSession).toHaveBeenCalledWith(2);
    } finally {
      await service.teardownOnSignOut();
      await m.ui.unmount();
    }
  });

  it("privacy toggle to nobody persists, stops publishing, and DELETEs server slot; toggling back re-publishes", async () => {
    const ownKey = new Uint8Array(32).fill(0x55);
    const peerKey = new Uint8Array(32).fill(0x66);
    const { crypto, transport, keys, getContacts } = makeFakeDeps(ownKey, peerKey);
    const service = new PirStatusService({ crypto, transport, keys, getContacts });
    const m = await mountWithService(service, true);
    try {
      await act(async () => { expect((await m.api.unlock("12345678")).ok).toBe(true); });
      expect(useSettingsStore.getState().onlineStatusVisibility).toBe("nobody");
      expect(transport.putSlot).not.toHaveBeenCalled();

      await fireEvent.press(m.ui.getByTestId("privacy-online-status-contacts"));
      expect(useSettingsStore.getState().onlineStatusVisibility).toBe("contacts");
      await waitFor(() => expect(transport.putSlot).toHaveBeenCalledTimes(1));

      await fireEvent.press(m.ui.getByTestId("privacy-online-status-nobody"));
      expect(useSettingsStore.getState().onlineStatusVisibility).toBe("nobody");
      await waitFor(() => expect(transport.deleteSlot).toHaveBeenCalledTimes(1));
      expect(usePirStatusStore.getState().liveByContact).toEqual({});

      // No publish/sweep while nobody
      await act(async () => { jest.advanceTimersByTime(PIR_STATUS_POLL_INTERVAL_MS); });
      expect(transport.putSlot).toHaveBeenCalledTimes(1);

      // Turning back on re-publishes
      await fireEvent.press(m.ui.getByTestId("privacy-online-status-contacts"));
      await waitFor(() => expect(transport.putSlot).toHaveBeenCalledTimes(2));
    } finally {
      await service.teardownOnSignOut();
      await m.ui.unmount();
    }
  });

  it("never falls back to a fixed test key in production when profile key is absent", async () => {
    const { crypto, transport, keys, getContacts } = makeFakeDeps(null, null);
    const service = new PirStatusService({ crypto, transport, keys, getContacts });
    usePirStatusStore.getState().setVisibility("contacts");
    const m = await mountWithService(service);
    try {
      await act(async () => { expect((await m.api.unlock("12345678")).ok).toBe(true); });
      await waitFor(() => expect(transport.registerSessionKey).toHaveBeenCalledTimes(1));
      expect(crypto.encryptSlot).not.toHaveBeenCalled();
      expect(transport.putSlot).not.toHaveBeenCalled();
      expect(usePirStatusStore.getState().liveByContact).toEqual({});
    } finally {
      await service.teardownOnSignOut();
      await m.ui.unmount();
    }
  });

  it("sign-out tears down PirStatusService, evicts session key, deletes server slot, and resets persisted visibility", async () => {
    const ownKey = new Uint8Array(32).fill(0x77);
    const peerKey = new Uint8Array(32).fill(0x88);
    const { crypto, transport, keys, getContacts } = makeFakeDeps(ownKey, peerKey);
    const service = new PirStatusService({ crypto, transport, keys, getContacts });
    usePirStatusStore.getState().setVisibility("contacts");
    const m = await mountWithService(service);
    try {
      await act(async () => { expect((await m.api.unlock("12345678")).ok).toBe(true); });
      await waitFor(() => expect(transport.registerSessionKey).toHaveBeenCalledTimes(1));
      await act(async () => { await service.teardownOnSignOut(); });
      useSettingsStore.getState().resetTogglesToDefaults();
      expect(crypto.freeSession).toHaveBeenCalledWith(1);
      expect(transport.evictSessionKey).toHaveBeenCalledTimes(1);
      expect(transport.deleteSlot).toHaveBeenCalledTimes(1);
      expect(useSettingsStore.getState().onlineStatusVisibility).toBe("nobody");
      expect(usePirStatusStore.getState().liveByContact).toEqual({});
    } finally {
      await m.ui.unmount();
    }
  });
  it("received gdot.profile.v1 status shares populate getContacts, decrypt with separate status key, and show live status in ChatRoom and GroupRoom headers", async () => {
    const aliceKey = new Uint8Array(32).fill(0xa1);
    const bobKey = new Uint8Array(32).fill(0xb2);
    const { crypto, transport } = makeFakeDeps(null, null);
    const pirStore = new MemoryPirStatusStore();
    const distribution = new PirStatusDistributionManager({
      store: pirStore,
      blockedSenderStore: { isBlocked: async () => false },
      audience: {
        listAcceptedConversationPeerIds: async () => ["alice"],
        listActiveGroupMemberIds: async () => [{ groupId: "grp-1", userIds: ["self", "alice", "bob"] }],
        listBlockedUserIds: async () => [],
        listActiveOwnDeviceIds: async () => ["dev-self"],
        getLocalIdentity: async () => ({ userId: "self", deviceId: "11111111-1111-4111-8111-111111111111" }),
      },
      transport: {
        sendDirectControl: jest.fn(async () => {}),
        sendGroupControl: jest.fn(async () => {}),
        sendOwnDeviceControl: jest.fn(async () => {}),
      },
      slotApi: {
        getMySlotIndex: async () => 42,
        rotateSlot: async () => 99,
      },
      onPeerRemoved: (uid) => usePirStatusStore.getState().removeContactStatus(uid),
    });

    const service = new PirStatusService({
      crypto,
      transport,
      keys: createPirStatusKeyProvider(pirStore),
      getContacts: () => distribution.getContacts(),
      distribution,
    });

    // Initially no contacts
    expect(service.getContacts()).toEqual([]);

    // Deliver 1:1 status share from alice and group status share from bob
    const aliceDev = "22222222-2222-4222-8222-222222222222";
    const bobDev = "33333333-3333-4333-8333-333333333333";
    await service.handleIncomingControl(
      serializeProfileControl({
        type: PROFILE_CONTROL_TYPE,
        rev: 1,
        dev: aliceDev,
        statusRev: 1,
        statusSlotIndex: 17,
        statusKey: bytesToBase64(aliceKey),
      }),
      { senderUserId: "alice", senderDeviceId: aliceDev, channel: "direct" },
    );
    await service.handleIncomingControl(
      serializeProfileControl({
        type: PROFILE_CONTROL_TYPE,
        rev: 1,
        dev: bobDev,
        statusRev: 1,
        statusSlotIndex: 29,
        statusKey: bytesToBase64(bobKey),
      }),
      { senderUserId: "bob", senderDeviceId: bobDev, channel: "group", groupId: "grp-1" },
    );

    expect(service.getContacts()).toHaveLength(2);

    function HeadersProbe() {
      const peerBadge = usePirContactStatus("alice");
      const groupBadge = usePirGroupOnlineStatus(["alice", "bob"]);
      return (
        <>
          <RoomHeaderOptions title="Alice" avatarUserId="alice" statusLabel={peerBadge?.label} statusOnline={peerBadge?.online} />
          <Text testID="chat-header-status">{peerBadge?.label ?? "none"}</Text>
          <Text testID="group-header-status">{groupBadge?.label ?? "none"}</Text>
        </>
      );
    }

    usePirStatusStore.getState().setVisibility("contacts");
    const m = await mountWithService(service);
    const headersUi = await render(<HeadersProbe />);
    try {
      await act(async () => { expect((await m.api.unlock("12345678")).ok).toBe(true); });
      await waitFor(() => {
        expect(usePirStatusStore.getState().liveByContact["alice"]?.online).toBe(true);
        expect(usePirStatusStore.getState().liveByContact["bob"]?.online).toBe(true);
      });
      // Decrypted with the separate status keys (aliceKey, bobKey)
      expect(crypto.decryptSlot).toHaveBeenCalledWith(aliceKey, 17, expect.any(String));
      expect(crypto.decryptSlot).toHaveBeenCalledWith(bobKey, 29, expect.any(String));
      // Both ChatRoom and GroupRoom headers reflect live status
      expect(headersUi.getByTestId("chat-header-status").props.children).toBe("Online");
      expect(headersUi.getByTestId("group-header-status").props.children).toBe("2 online");

      // Stranger status revocation removes alice silently
      await act(async () => {
        const handled = await service.handleStrangerRevocation(
          serializeProfileControl({
            type: PROFILE_CONTROL_TYPE,
            rev: 2,
            dev: aliceDev,
            statusRev: 2,
            statusSlotIndex: null,
            statusKey: null,
          }),
          { senderUserId: "alice", senderDeviceId: aliceDev },
        );
        expect(handled).toBe(true);
      });
      expect(service.getContacts().some((c) => c.contactId === "alice")).toBe(false);
      expect(headersUi.getByTestId("chat-header-status").props.children).toBe("none");
      expect(headersUi.getByTestId("group-header-status").props.children).toBe("1 online");
    } finally {
      await service.teardownOnSignOut();
      await headersUi.unmount();
      await m.ui.unmount();
    }
  });
});
