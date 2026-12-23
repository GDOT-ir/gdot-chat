import { GestureHandlerRootView } from "react-native-gesture-handler";
/**
 * GC-16 at the UI level: the REAL AppLockProvider over the REAL SqlCipherDatabase (expo-sqlite is a
 * fake native layer). Two overlapping unlocks open the database once, and a dead native handle
 * hit by a send in ChatRoom / GroupRoom locks the app (→ /lock, DB reopened on the next unlock)
 * instead of failing the same way on every later call. Each test builds its own services, store,
 * database instance and ids.
 */
import React, { useEffect } from "react";
import { AppState, Text } from "react-native";
import { act, render, screen, userEvent, waitFor } from "@testing-library/react-native";

import ChatRoomScreen from "@/app/ChatRoom";
import GroupRoomScreen from "@/app/GroupRoom";
import { SqlCipherDatabase } from "@/lib/db/database.native";
import { fakeExpoSqlite as fake } from "@/lib/test/fake-expo-sqlite";
import { AppLockProvider, useAppLock } from "@/lib/providers/app-lock-provider";
import { AppServicesProvider } from "@/lib/services/app-services-context";
import { AppLockStore } from "@/lib/session/app-lock-store";
import { mockAppServices, randomId } from "./helpers";

jest.mock("@/lib/providers/app-lock-provider", () => jest.requireActual("@/lib/providers/app-lock-provider"));
jest.mock("@/lib/crypto/init-signal", () => ({ ensureSignalInitialized: jest.fn(async () => undefined) }));
jest.mock("expo-secure-store", () => {
  const mem = new Map<string, string>();
  return {
    getItemAsync: jest.fn(async (k: string) => mem.get(k) ?? null),
    setItemAsync: jest.fn(async (k: string, v: string) => void mem.set(k, v)),
    deleteItemAsync: jest.fn(async (k: string) => void mem.delete(k)),
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: 2,
  };
});
jest.mock("@/lib/db/migration-runner", () => ({
  MigrationRunner: class {
    async runMigrations() {}
  },
}));

/** Refcounted fake of expo-sqlite's native layer (lib/test/fake-expo-sqlite.ts). */
jest.mock("expo-sqlite", () => require("@/lib/test/fake-expo-sqlite").fakeExpoSqlite.module);

const expoRouter = jest.requireMock("expo-router") as {
  useLocalSearchParams: jest.Mock;
  usePathname: jest.Mock;
  router: { replace: jest.Mock };
};

type Api = ReturnType<typeof useAppLock>;
function Probe({ onReady }: { onReady: (a: Api) => void }) {
  const api = useAppLock();
  useEffect(() => {
    onReady(api);
  }, [api, onReady]);
  return <Text>probe</Text>;
}

let warn: jest.SpyInstance;
let log: jest.SpyInstance;
beforeEach(() => {
  fake.reset();
  expoRouter.router.replace.mockClear();
  jest.spyOn(AppState, "addEventListener").mockImplementation((() => ({ remove: () => undefined })) as never);
  warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
  log = jest.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => {
  warn.mockRestore();
  log.mockRestore();
  jest.restoreAllMocks();
});

function kekMock() {
  return {
    hasKek: jest.fn(async () => true),
    getLockMode: jest.fn(async () => "pin" as const),
    getPassphraseForDb: jest.fn(async () => `pass-${randomId("k")}`),
    clearCachedPassphrase: jest.fn(),
    hasCachedPassphrase: jest.fn(() => false),
    canUseBiometric: jest.fn(async () => false),
    wipeKek: jest.fn(async () => undefined),
  };
}

describe("real AppLockProvider + SqlCipherDatabase: concurrent unlocks (GC-16)", () => {
  it("two overlapping unlock() calls unwrap the KEK once and open the database once", async () => {
    const db = new SqlCipherDatabase();
    const store = new AppLockStore();
    const kek = kekMock();
    const services = mockAppServices({
      appLockStore: store as never,
      kekManager: kek as never,
      db: db as never,
      syncService: { start: jest.fn(), stop: jest.fn(async () => undefined) } as never,
    });
    let api!: Api;
    await render(
      <GestureHandlerRootView style={{ flex: 1 }}><AppServicesProvider value={services}>
        <AppLockProvider>
          <Probe onReady={(a) => void (api = a)} />
        </AppLockProvider>
      </AppServicesProvider></GestureHandlerRootView>,
    );
    await waitFor(() => expect(api).toBeTruthy());

    let release!: () => void;
    fake.openGate = new Promise<void>((r) => (release = r));
    let results: { ok: boolean }[] = [];
    await act(async () => {
      const both = Promise.all([api.unlock("12345678"), api.unlock("12345678")]);
      await Promise.resolve();
      release();
      results = await both;
    });
    expect(results.map((r) => r.ok)).toEqual([true, true]);
    expect(kek.getPassphraseForDb).toHaveBeenCalledTimes(1);
    expect(fake.openCalls).toBe(1);
    expect(fake.liveCount).toBe(1);
    expect(fake.refCount).toBe(1);
    expect(db.isOpen()).toBe(true);
    expect(store.isUnlocked).toBe(true);
  });
});

function chatServices(id: string, base: Record<string, unknown>, send: () => Promise<void>) {
  return mockAppServices({
    ...base,
    messageStore: { listByConversation: jest.fn(async () => []) } as never,
    conversationStore: {
      getById: jest.fn(async () => ({ id, peerUserId: randomId("peer"), peerDeviceId: randomId("dev"), peerUsername: "peer" })),
    } as never,
    attachmentStore: { get: jest.fn(async () => null) } as never,
    syncService: {
      start: jest.fn(),
      stop: jest.fn(async () => undefined),
      sendOutgoing: jest.fn(send),
      sendOutgoingMedia: jest.fn(),
      sendReaction: jest.fn(),
      setReactionAppliedHandler: jest.fn(),
      retryIdentityQuarantine: jest.fn(),
    } as never,
    signalService: {
      getIdentityTrust: jest.fn(async () => ({ keyChanged: false })),
      acceptNewIdentityKey: jest.fn(),
      getSafetyNumber: jest.fn(async () => "12345678901234567890"),
    } as never,
    identityStore: { getLocalIdentity: jest.fn(async () => ({ userId: randomId("u"), deviceId: randomId("d") })) } as never,
    groupStore: { getGroup: jest.fn(async () => ({ id })) } as never,
  });
}

function groupServices(id: string, base: Record<string, unknown>, send: () => Promise<void>) {
  return mockAppServices({
    ...base,
    messageStore: { listByConversation: jest.fn(async () => []) } as never,
    syncService: {
      start: jest.fn(),
      stop: jest.fn(async () => undefined),
      sendGroupOutgoing: jest.fn(send),
      sendGroupOutgoingMedia: jest.fn(),
      sendReaction: jest.fn(),
      getGroupReceiptAggregate: jest.fn(async () => null),
      markGroupMessagesRead: jest.fn(async () => undefined),
      setReactionAppliedHandler: jest.fn(),
    } as never,
    identityStore: { getLocalIdentity: jest.fn(async () => ({ userId: randomId("u"), deviceId: randomId("d") })) } as never,
    groupStore: {
      getGroup: jest.fn(async () => ({ id })),
      touchPreview: jest.fn(async () => undefined),
      listMembers: jest.fn(async () => []),
    } as never,
  });
}

const rooms = [
  { name: "ChatRoom", Screen: ChatRoomScreen, services: chatServices, input: "chat-composer-input", path: "/ChatRoom" },
  { name: "GroupRoom", Screen: GroupRoomScreen, services: groupServices, input: "group-composer-input", path: "/GroupRoom" },
] as const;

describe.each(rooms)("$name: dead DB handle during a send (GC-16)", ({ Screen, services, input, path }) => {
  async function mountUnlockedRoom() {
    const id = randomId("room");
    expoRouter.useLocalSearchParams.mockReturnValue({ id, name: "Room" });
    expoRouter.usePathname.mockReturnValue(path);
    const db = new SqlCipherDatabase();
    const store = new AppLockStore();
    const kek = kekMock();
    // The send touches the DB first (like media-transfer / outbox inserting the message row).
    const send = jest.fn(async () => {
      await db.run("INSERT INTO messages (id) VALUES (?)", [randomId("m")]);
    });
    const svc = services(id, { appLockStore: store, kekManager: kek, db }, send);
    let api!: Api;
    await render(
      <GestureHandlerRootView style={{ flex: 1 }}><AppServicesProvider value={svc}>
        <AppLockProvider>
          <Probe onReady={(a) => void (api = a)} />
          <Screen />
        </AppLockProvider>
      </AppServicesProvider></GestureHandlerRootView>,
    );
    await waitFor(() => expect(api).toBeTruthy());
    await act(async () => {
      expect((await api.unlock("12345678")).ok).toBe(true);
    });
    await screen.findByTestId(input);
    return { db, store, send, get api() { return api; } };
  }

  async function sendText(text: string) {
    const user = userEvent.setup();
    await user.type(screen.getByTestId(input), text);
    await user.press(await screen.findByLabelText("Send message"));
  }

  it("a healthy handle sends (control)", async () => {
    const m = await mountUnlockedRoom();
    await sendText(`hi ${randomId("t")}`);
    await waitFor(() => expect(m.send).toHaveBeenCalledTimes(1));
    expect(m.store.isUnlocked).toBe(true);
    expect(fake.sqlLog.filter((q) => /INSERT INTO messages/.test(q))).toHaveLength(1);
  });

  it("the dead native handle locks the app and routes to /lock; the cached dead object is released", async () => {
    const m = await mountUnlockedRoom();
    fake.gc(fake.wrappers[0]!); // the GC'd-wrapper failure: every call on the cached handle NPEs

    await sendText(`hi ${randomId("t")}`);
    await waitFor(() => expect(m.store.isUnlocked).toBe(false));
    expect(m.db.isOpen()).toBe(false);
    expect(expoRouter.router.replace).toHaveBeenCalledWith("/lock");
    await waitFor(() => expect(m.api.dbReady).toBe(false));
    await waitFor(() => expect(fake.cache).toHaveLength(0));

    // Any later DB call fails fast and quietly.
    await expect(m.db.run("SELECT 1")).rejects.toMatchObject({ code: "DB_LOCKED" });
  });

  it("after the lock the next unlock reopens a FRESH native object and sending works again", async () => {
    const m = await mountUnlockedRoom();
    const deadId = fake.cache[0]!.id;
    fake.gc(fake.wrappers[0]!);
    await sendText(`hi ${randomId("t")}`);
    await waitFor(() => expect(m.store.isUnlocked).toBe(false));
    await waitFor(() => expect(fake.cache).toHaveLength(0));

    await act(async () => {
      expect((await m.api.unlock("12345678")).ok).toBe(true);
    });
    expect(m.db.isOpen()).toBe(true);
    expect(fake.cache[0]!.id).not.toBe(deadId);
    expect(fake.liveCount).toBe(1);
    await m.db.run("INSERT INTO messages (id) VALUES (?)", [randomId("m")]);
    expect(fake.sqlLog.filter((q) => /INSERT INTO messages/.test(q))).toHaveLength(1);
    expect(m.store.isUnlocked).toBe(true);
  });
});
