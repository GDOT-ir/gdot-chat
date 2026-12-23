import { GestureHandlerRootView } from "react-native-gesture-handler";
/**
 * GC-17 end to end in the UI: the REAL AppLockProvider + SyncProvider + ChatRoom / GroupRoom over a
 * REAL SQLite database (system sqlite3 CLI) with the real IdentityStore / CryptoKeyStore /
 * hardware-wrapped identity key. Register (persistNewAccount) → lock (plaintext key cache wiped,
 * DB closed) → unlock → send a text and a voice note: every send seals with the identity key read
 * back from storage by a fresh store, like the session / sender-key sealing does. A phone whose key
 * column is NULL lands on the set-up-again screen and sync never starts. Each test owns its own
 * database file, hardware keys, ids and services.
 */
import { execFileSync } from "node:child_process";

import React, { useEffect } from "react";
import { AppState, Text } from "react-native";
import { act, render, screen, userEvent, waitFor } from "@testing-library/react-native";

import ChatRoomScreen from "@/app/ChatRoom";
import GroupRoomScreen from "@/app/GroupRoom";
import { CryptoKeyStore } from "@/lib/db/crypto-key-store";
import type { IDatabase, SqlParams } from "@/lib/db/database-types";
import { IdentityStore } from "@/lib/db/identity-store";
import { MigrationRunner } from "@/lib/db/migration-runner";
import { persistNewAccount } from "@/lib/identity/account-setup";
import { HardwareKeys } from "@/lib/identity/hardware-keys";
import { HardwareWrappedCryptoKeyStore, IdentityKeyProtector } from "@/lib/identity/identity-key-protector";
import { RECORD_PURPOSE_SESSION, RecordCipher } from "@/lib/identity/record-protection";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import { AppLockProvider, useAppLock } from "@/lib/providers/app-lock-provider";
import { SET_UP_AGAIN_ROUTE, SyncProvider } from "@/lib/providers/sync-provider";
import { AppServicesProvider } from "@/lib/services/app-services-context";
import { AppLockStore } from "@/lib/session/app-lock-store";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";
import { SqliteCliDatabase } from "@/lib/test/sqlite-cli-database";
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

type Finish = (r: { uri: string; durationMs: number }) => void;
const mockFinish: { voice?: Finish } = {};
jest.mock("@/hooks/use-voice-recorder", () => {
  const actual = jest.requireActual("@/hooks/use-voice-recorder");
  return {
    ...actual,
    useVoiceRecorder: (o: { onMaxDuration?: Finish }) => {
      mockFinish.voice = o.onMaxDuration;
      return actual.useVoiceRecorder(o);
    },
  };
});

const hasSqlite = (() => {
  try {
    execFileSync("sqlite3", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const expoRouter = jest.requireMock("expo-router") as {
  useLocalSearchParams: jest.Mock;
  usePathname: jest.Mock;
  router: { replace: jest.Mock };
};

/** Real SQLite behind the app's IDatabase contract: open() migrates, close() closes. */
class RealSqlDb implements IDatabase {
  readonly inner = new SqliteCliDatabase();
  private migrated = false;
  opens = 0;
  async open(): Promise<void> {
    this.opens += 1;
    await this.inner.open();
    if (!this.migrated) await new MigrationRunner().runMigrations(this.inner);
    this.migrated = true;
  }
  close() {
    return this.inner.close();
  }
  isOpen() {
    return this.inner.isOpen();
  }
  deleteDatabase() {
    return this.inner.deleteDatabase();
  }
  private guard() {
    if (!this.inner.isOpen()) throw Object.assign(new Error("DB_LOCKED"), { code: "DB_LOCKED" });
  }
  async run(sql: string, params?: SqlParams) {
    this.guard();
    return this.inner.run(sql, params);
  }
  async getFirst<T>(sql: string, params?: SqlParams) {
    this.guard();
    return this.inner.getFirst<T>(sql, params);
  }
  async getAll<T>(sql: string, params?: SqlParams) {
    this.guard();
    return this.inner.getAll<T>(sql, params);
  }
  withTransaction<T>(fn: () => Promise<T>) {
    return this.inner.withTransaction(fn);
  }
}

type Api = ReturnType<typeof useAppLock>;
function Probe({ onReady }: { onReady: (a: Api) => void }) {
  const api = useAppLock();
  useEffect(() => {
    onReady(api);
  }, [api, onReady]);
  return <Text>probe</Text>;
}

/** Like the router: screens behind the lock render only while the DB is open. */
function WhenUnlocked({ children }: { children: React.ReactNode }) {
  const { dbReady, isUnlocked } = useAppLock();
  return dbReady && isUnlocked ? <>{children}</> : null;
}

const rnd = (n: number) => {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = Math.floor(Math.random() * 256);
  return b;
};

/** What persistNewAccount receives after the server accepted the account (fresh random keys). */
function newAccountFixture() {
  const userId = randomId("user");
  const deviceId = randomId("dev");
  return {
    username: randomId("name"),
    device: {
      deviceId,
      registrationId: 1 + Math.floor(Math.random() * 16000),
      identity: { publicKey: new Uint8Array([0x05, ...rnd(32)]), privateKey: rnd(32) },
      signedPreKey: { keyId: 1, publicKey: new Uint8Array([0x05, ...rnd(32)]), privateKey: rnd(32), signature: rnd(64) },
      oneTimePreKeys: [1, 2, 3].map((keyId) => ({ keyId, publicKey: new Uint8Array([0x05, ...rnd(32)]), privateKey: rnd(32) })),
      dsk: { publicKey: rnd(65), level: "STRONGBOX" },
      dskAlias: `dsk-${deviceId}`,
    } as never,
    account: {
      result: { userId, deviceId },
      accountId: randomId("acct"),
      mikPublic: rnd(32),
      uskPublic: rnd(32),
      uskSeed: rnd(32),
      list: { version: 1 },
    } as never,
  };
}

let warn: jest.SpyInstance;
beforeEach(() => {
  expoRouter.router.replace.mockClear();
  jest.spyOn(AppState, "addEventListener").mockImplementation((() => ({ remove: () => undefined })) as never);
  warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  warn.mockRestore();
  jest.restoreAllMocks();
});

const rooms = [
  { name: "ChatRoom", Screen: ChatRoomScreen, input: "chat-composer-input", group: false },
  { name: "GroupRoom", Screen: GroupRoomScreen, input: "group-composer-input", group: true },
] as const;

const dbs: RealSqlDb[] = [];
afterEach(async () => {
  for (const db of dbs.splice(0)) await db.deleteDatabase();
});

(hasSqlite ? describe.each(rooms) : describe.skip.each(rooms))("$name: register → lock → unlock → send (GC-17)", ({ Screen, input, group }) => {
  async function mount() {
    const id = randomId("room");
    expoRouter.useLocalSearchParams.mockReturnValue({ id, name: "Room" });
    expoRouter.usePathname.mockReturnValue(group ? "/GroupRoom" : "/ChatRoom");
    const db = new RealSqlDb();
    dbs.push(db);
    const store = new AppLockStore();
    const hardwareKeys = new HardwareKeys({ native: new MemoryNativeKeyBackend("STRONGBOX"), software: new SoftwareKeyBackend(new MemorySecretStorage()) });
    const protector = new IdentityKeyProtector(hardwareKeys);
    const identityStore = new IdentityStore(db);
    const cryptoKeyStore = new HardwareWrappedCryptoKeyStore(new CryptoKeyStore(db), protector);
    // app-services.ts: the plaintext identity key cache is dropped on every lock.
    store.onLock(() => cryptoKeyStore.forgetCachedIdentityKey());

    /** Every send seals a record with the key read back from storage (fresh store instance). */
    const sealed: string[] = [];
    const sealWithStoredKey = async (what: string) => {
      const fresh = new HardwareWrappedCryptoKeyStore(new CryptoKeyStore(db), protector);
      await new RecordCipher(() => fresh.getIdentityPrivateKey()).seal(RECORD_PURPOSE_SESSION, new Uint8Array([1]), new Uint8Array([2]));
      sealed.push(what);
    };
    const start = jest.fn(async () => undefined);
    const services = mockAppServices({
      appLockStore: store as never,
      db: db as never,
      identityStore: identityStore as never,
      cryptoKeyStore: cryptoKeyStore as never,
      kekManager: {
        hasKek: jest.fn(async () => true),
        getLockMode: jest.fn(async () => "pin" as const),
        getPassphraseForDb: jest.fn(async () => "pass"),
        clearCachedPassphrase: jest.fn(),
        hasCachedPassphrase: jest.fn(() => false),
        canUseBiometric: jest.fn(async () => false),
        wipeKek: jest.fn(async () => undefined),
      } as never,
      messageStore: { listByConversation: jest.fn(async () => []) } as never,
      conversationStore: {
        getById: jest.fn(async () => ({ id, peerUserId: randomId("peer"), peerDeviceId: randomId("pd"), peerUsername: "peer" })),
      } as never,
      attachmentStore: { get: jest.fn(async () => null) } as never,
      draftStore: { get: jest.fn(async () => ""), set: jest.fn(async () => undefined), clear: jest.fn(async () => undefined) } as never,
      signalService: {
        getIdentityTrust: jest.fn(async () => ({ keyChanged: false })),
        acceptNewIdentityKey: jest.fn(),
        getSafetyNumber: jest.fn(async () => "12345678901234567890"),
      } as never,
      groupStore: { getGroup: jest.fn(async () => ({ id })), touchPreview: jest.fn(async () => undefined), listMembers: jest.fn(async () => []) } as never,
      syncService: {
        start,
        stop: jest.fn(async () => undefined),
        sendOutgoing: jest.fn(async () => sealWithStoredKey("text")),
        sendOutgoingMedia: jest.fn(async () => sealWithStoredKey("voice")),
        sendGroupOutgoing: jest.fn(async () => sealWithStoredKey("text")),
        sendGroupOutgoingMedia: jest.fn(async () => sealWithStoredKey("voice")),
        sendReaction: jest.fn(),
        getGroupReceiptAggregate: jest.fn(async () => null),
        markGroupMessagesRead: jest.fn(async () => undefined),
        setReactionAppliedHandler: jest.fn(),
        retryIdentityQuarantine: jest.fn(),
      } as never,
    });
    let api!: Api;
    await render(
      <GestureHandlerRootView style={{ flex: 1 }}><AppServicesProvider value={services}>
        <AppLockProvider>
          <SyncProvider>
            <Probe onReady={(a) => void (api = a)} />
            <WhenUnlocked>
              <Screen />
            </WhenUnlocked>
          </SyncProvider>
        </AppLockProvider>
      </AppServicesProvider></GestureHandlerRootView>,
    );
    await waitFor(() => expect(api).toBeTruthy());
    const unlock = async () => {
      await act(async () => {
        expect((await api.unlock("12345678")).ok).toBe(true);
      });
    };
    const lock = async () => {
      await act(async () => store.lock());
      await waitFor(() => expect(db.isOpen()).toBe(false));
    };
    return { db, store, start, sealed, identityStore, cryptoKeyStore, hardwareKeys, unlock, lock };
  }

  it("the key survives the lock: after unlock the self-check passes, sync starts, text and voice send", async () => {
    const m = await mount();
    await m.unlock();
    const fx = newAccountFixture();
    await persistNewAccount({
      ...fx,
      hardwareKeys: m.hardwareKeys,
      identityStore: m.identityStore,
      cryptoKeyStore: m.cryptoKeyStore,
      ownIdentityStore: { save: jest.fn(async () => undefined) } as never,
      deviceListStore: { save: jest.fn(async () => undefined) } as never,
    });
    await m.lock();
    m.start.mockClear();
    await m.unlock();
    await waitFor(() => expect(m.start).toHaveBeenCalledTimes(1));
    expect(expoRouter.router.replace).not.toHaveBeenCalledWith(SET_UP_AGAIN_ROUTE);

    await screen.findByTestId(input);
    const user = userEvent.setup();
    await user.type(screen.getByTestId(input), `hi ${randomId("t")}`);
    await user.press(await screen.findByLabelText("Send message"));
    await waitFor(() => expect(m.sealed).toEqual(["text"]));
    await act(async () => {
      mockFinish.voice!({ uri: `file:///rec/${randomId("r")}.m4a`, durationMs: 1500 });
    });
    await waitFor(() => expect(m.sealed).toEqual(["text", "voice"]));
    expect(screen.queryByText(/no identity key/i)).toBeNull();
  });

  it("a NULL identity key (the GC-17 phones): unlock goes to the set-up-again screen and sync never starts", async () => {
    const m = await mount();
    await m.unlock();
    const fx = newAccountFixture();
    await persistNewAccount({
      ...fx,
      hardwareKeys: m.hardwareKeys,
      identityStore: m.identityStore,
      cryptoKeyStore: m.cryptoKeyStore,
      ownIdentityStore: { save: jest.fn(async () => undefined) } as never,
      deviceListStore: { save: jest.fn(async () => undefined) } as never,
    });
    // What the old ordering left behind: the row without its key.
    await m.db.run("UPDATE local_identity SET identity_key_private = NULL WHERE id = 1");
    await m.lock();
    m.start.mockClear();
    await m.unlock();
    await waitFor(() => expect(expoRouter.router.replace).toHaveBeenCalledWith(SET_UP_AGAIN_ROUTE));
    expect(m.start).not.toHaveBeenCalled();
  });
});
