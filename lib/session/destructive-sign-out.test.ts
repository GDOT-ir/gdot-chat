import { signTestBytes } from "@/lib/test/sign-test-helper";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as stubFs from "@/lib/test/expo-file-system-stub";

import * as SecureStore from "expo-secure-store";
import {
  __resetBiometricStub,
  __setBiometricStub,
  SecurityLevel,
} from "expo-local-authentication";

import { registerUser } from "@/lib/auth/registration";
import { ensureSignalInitialized } from "@/lib/crypto/init-signal";
import { LibSignalAdapter } from "@/lib/crypto/libsignal-adapter";
import { generateRecoveryEntropy } from "@/lib/identity/recovery-code";
import { FakeIdentityServer } from "@/lib/test/fake-identity-server";
import { KekManager } from "@/lib/db/kek-manager";
import { createNativeVaultFileAccess } from "@/lib/media/chunk-file.web";
import { MediaPlaybackVault } from "@/lib/media/media-playback-vault";
import { AuthStore } from "@/lib/session/auth-store";
import {
  DESTRUCTIVE_SIGN_OUT_STEPS,
  destructiveSignOut,
  type DestructiveSignOutDeps,
} from "@/lib/session/destructive-sign-out";
import {
  MemoryPendingRevokeStore,
  PENDING_REVOKE_KEY,
  SecureStorePendingRevokeStore,
} from "@/lib/session/pending-revoke-store";
import { createMemoryPhone } from "@/lib/test/memory-phone";
import { useFastPinKdf, useRealPinKdf } from "@/lib/test/fast-pin-kdf";
import { secureStoreSecretStorage } from "@/lib/identity/app-hardware-keys";
import { DSK_ALIAS, HardwareKeys, IDENTITY_WRAP_ALIAS } from "@/lib/identity/hardware-keys";
import { HardwareWrappedCryptoKeyStore, IdentityKeyProtector } from "@/lib/identity/identity-key-protector";
import { SoftwareKeyBackend } from "@/lib/identity/software-keys";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";
import { resetZustandStores, type ResettableStore } from "@/lib/session/reset-zustand-stores";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

/** Stand-ins for the app's zustand stores (the real list is covered by the jest UI suite). */
const persisted = new Map<string, string>();
const usePrefs = create<{ toggles: Record<string, boolean> }>()(
  persist(() => ({ toggles: {} as Record<string, boolean> }), {
    name: "test_prefs_v1",
    storage: createJSONStorage(() => ({
      getItem: (k: string) => persisted.get(k) ?? null,
      setItem: (k: string, v: string) => void persisted.set(k, v),
      removeItem: (k: string) => void persisted.delete(k),
    })),
  }),
);
const useChats = create<{ chats: string[] }>()(() => ({ chats: [] }));
const ALL_STORES = { usePrefs, useChats } as unknown as Record<string, ResettableStore>;
const resetAllStores = () => resetZustandStores(Object.values(ALL_STORES));

type StubbedSecureStore = typeof SecureStore & {
  __resetSecureStoreStub(): void;
  __keys(): string[];
  __setCanUseBiometricAuthentication(v: boolean): void;
};
const stub = SecureStore as StubbedSecureStore;

const id = () => crypto.randomUUID();

function authResult(userId = id(), deviceId = id()) {
  return {
    accessToken: `a.${id()}`,
    refreshToken: `r.${id()}`,
    accessTokenExpiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    userId,
    deviceId,
  };
}

/** Fake deps that record the order of every step. */
function recordingDeps(overrides: Partial<DestructiveSignOutDeps> = {}) {
  const calls: string[] = [];
  const pendingRevokes = new MemoryPendingRevokeStore();
  const refresh = `r.${id()}`;
  const deps: DestructiveSignOutDeps = {
    authApi: { logout: async () => void calls.push("logout") },
    authStore: {
      getRefreshToken: async () => refresh,
      clear: async () => void calls.push("clear-secure-store"),
    },
    pendingRevokes,
    stopSync: async () => void calls.push("stop-sync"),
    db: { deleteDatabase: async () => void calls.push("delete-database") },
    kekManager: { wipeKek: async () => void calls.push("wipe-kek") },
    hardwareKeys: { deleteAll: async () => void calls.push("delete-hardware-keys") },
    wipeMedia: async () => void calls.push("wipe-media"),
    clearCrashReports: async () => void calls.push("clear-crash-reports"),
    clearAccountExports: async () => void calls.push("clear-account-exports"),
    resetStores: async () => void calls.push("reset-stores"),
    resetMemory: () => void calls.push("reset-memory"),
    lockApp: () => void calls.push("lock"),
    ...overrides,
  };
  return { deps, calls, pendingRevokes, refresh };
}

// Real Argon2id takes seconds per PIN on a busy machine and pushed these tests past the 5 s
// timeout; the real KDF has its own tests (pin-argon2, kek-manager-argon2).
beforeEach(() => {
  useFastPinKdf();
});

afterEach(() => {
  useRealPinKdf();
});

describe("destructiveSignOut — orchestration", () => {
  it("online: revokes on the server first, then wipes everything in order", async () => {
    const { deps, calls, pendingRevokes } = recordingDeps();
    const result = await destructiveSignOut(deps);
    expect(result).toEqual({ server: "revoked", failures: [] });
    expect(calls).toEqual(["logout", ...DESTRUCTIVE_SIGN_OUT_STEPS]);
    expect(await pendingRevokes.list()).toEqual([]);
  });

  it("offline: queues the refresh token for a later revoke and still wipes everything", async () => {
    const { deps, calls, pendingRevokes, refresh } = recordingDeps({
      authApi: { logout: async () => Promise.reject(new TypeError("Network request failed")) },
    });
    const result = await destructiveSignOut(deps);
    expect(result.server).toBe("queued");
    expect(result.failures).toEqual([]);
    expect(await pendingRevokes.list()).toEqual([refresh]);
    expect(calls).toEqual([...DESTRUCTIVE_SIGN_OUT_STEPS]);
  });

  it("a hanging server does not block the wipe (timeout → queued)", async () => {
    const { deps, calls, pendingRevokes, refresh } = recordingDeps({
      authApi: { logout: () => new Promise<void>(() => undefined) },
      logoutTimeoutMs: 20,
    });
    const result = await destructiveSignOut(deps);
    expect(result.server).toBe("queued");
    expect(await pendingRevokes.list()).toEqual([refresh]);
    expect(calls).toEqual([...DESTRUCTIVE_SIGN_OUT_STEPS]);
  });

  it("no session (no / offline refresh token): skips the server, still wipes", async () => {
    for (const token of [null, "offline.abc"]) {
      let logoutCalled = false;
      const { deps, calls } = recordingDeps({
        authApi: { logout: async () => void (logoutCalled = true) },
        authStore: { getRefreshToken: async () => token, clear: async () => undefined },
      });
      const result = await destructiveSignOut(deps);
      expect(result.server).toBe("no-session");
      expect(logoutCalled).toBe(false);
      expect(calls).toContain("delete-database");
    }
  });

  it("signs the device's own removal before the server logout; failures or hangs never block the wipe", async () => {
    const order: string[] = [];
    const ok = recordingDeps({ signSelfRemoval: async () => (order.push("self"), "signed"), authApi: { logout: async () => void order.push("logout") } });
    const r1 = await destructiveSignOut(ok.deps);
    expect(r1.selfRemoval).toBe("signed");
    // The accepted signed removal already revoked the tokens: no second (failing) server logout.
    expect(order).toEqual(["self"]);
    expect(r1.server).toBe("revoked");

    const failing = recordingDeps({ signSelfRemoval: async () => Promise.reject(new Error("403")) });
    const r2 = await destructiveSignOut(failing.deps);
    expect(r2).toMatchObject({ selfRemoval: "error", server: "revoked", failures: [] });
    expect(failing.calls).toEqual(["logout", ...DESTRUCTIVE_SIGN_OUT_STEPS]);

    const hanging = recordingDeps({ signSelfRemoval: () => new Promise(() => undefined), logoutTimeoutMs: 20 });
    expect((await destructiveSignOut(hanging.deps)).selfRemoval).toBe("error");
    expect(hanging.calls).toContain("delete-database");

    let called = false;
    const offline = recordingDeps({
      signSelfRemoval: async () => void (called = true),
      authStore: { getRefreshToken: async () => "offline.x", clear: async () => undefined },
    });
    expect((await destructiveSignOut(offline.deps)).selfRemoval).toBe("skipped");
    expect(called).toBe(false);
  });

  it("a failing step is reported and never stops the remaining steps", async () => {
    const { deps, calls } = recordingDeps({
      db: { deleteDatabase: async () => Promise.reject(new Error("database is locked")) },
      wipeMedia: async () => Promise.reject(new Error("EBUSY")),
    });
    const result = await destructiveSignOut(deps);
    expect(result.failures).toEqual([
      { step: "delete-database", error: "database is locked" },
      { step: "wipe-media", error: "EBUSY" },
    ]);
    for (const s of ["wipe-kek", "clear-secure-store", "reset-stores", "reset-memory", "lock"]) {
      expect(calls).toContain(s);
    }
  });
});

describe("destructiveSignOut — nothing remains on the phone", () => {
  beforeEach(() => {
    stub.__resetSecureStoreStub();
    __resetBiometricStub();
    __setBiometricStub({ enrolled: false, level: SecurityLevel.NONE });
    stub.__setCanUseBiometricAuthentication(false);
  });

  /** A phone with account A signed in: KEK, DB with data, media files, tokens, store state. */
  async function phoneWithAccountA() {
    const pin = `pin-${id().slice(0, 8)}!!`;
    const kek = new KekManager();
    await kek.createKek(pin);
    const phone = createMemoryPhone();
    await phone.db.open(await kek.getPassphraseForDb({ pin }));

    const a = authResult();
    const authStore = new AuthStore();
    await authStore.setTokens(a);
    await phone.stores.identityStore.saveLocalIdentity({
      userId: a.userId,
      deviceId: a.deviceId,
      username: "alice",
      registrationId: 11,
      identityKeyPublic: new Uint8Array(32).fill(1),
    });
    await phone.stores.cryptoKeyStore.saveIdentityPrivateKey(new Uint8Array(32).fill(2));
    await phone.stores.messageStore.insert({
      id: id(),
      conversationId: "conv-a",
      direction: "incoming",
      plaintext: "secret from A's chat",
      createdAt: Date.now(),
    } as never);
    await phone.stores.conversationStore.upsert({ id: "conv-a" } as never);

    const native = { cleared: 0 };
    const files = createNativeVaultFileAccess();
    const vault = new MediaPlaybackVault({
      files,
      native: {
        registerSession: () => undefined,
        unregisterSession: () => undefined,
        clearAll: () => void native.cleared++,
      },
    });
    await files.writeFileBytes(files.durableUri("att-1"), new Uint8Array([1, 2, 3]));
    await files.writeFileBytes(files.durableUri("att-2", "jpg"), new Uint8Array([4]));
    await files.writeFileBytes(files.tmpUri("att-1", "mp4"), new Uint8Array([5]));

    usePrefs.setState({ toggles: { notifications: false } });
    useChats.setState({ chats: ["conv-a"] });
    expect(persisted.get("test_prefs_v1")).toContain("notifications");

    // Device-bound keys: the identity wrap key in (simulated) hardware, plus a DSK left in
    // SecureStore by an older app version (software fallback; since decision 2026-12-06 (3) the
    // facade no longer falls back, but such leftovers must still be wiped).
    const hwNative = new MemoryNativeKeyBackend("SE");
    const hardwareKeys = new HardwareKeys({ native: hwNative, software: new SoftwareKeyBackend(secureStoreSecretStorage) });
    const wrapped = new HardwareWrappedCryptoKeyStore(phone.stores.cryptoKeyStore, new IdentityKeyProtector(hardwareKeys));
    await wrapped.saveIdentityPrivateKey(crypto.getRandomValues(new Uint8Array(32)));
    expect(hwNative.aliases).toContain(IDENTITY_WRAP_ALIAS);
    await new SoftwareKeyBackend(secureStoreSecretStorage).generateSigningKey(DSK_ALIAS);
    expect((await hardwareKeys.securityLevel(DSK_ALIAS))?.backend).toBe("software");
    expect(stub.__keys().some((k) => k.includes(DSK_ALIAS))).toBe(true);

    return { pin, kek, phone, authStore, a, vault, files, native, hardwareKeys, hwNative };
  }

  function depsFor(p: Awaited<ReturnType<typeof phoneWithAccountA>>, logout: () => Promise<void>) {
    return {
      authApi: { logout },
      authStore: p.authStore,
      pendingRevokes: new SecureStorePendingRevokeStore(),
      stopSync: async () => undefined,
      db: p.phone.db,
      kekManager: p.kek,
      hardwareKeys: p.hardwareKeys,
      wipeMedia: () => p.vault.wipeAll(),
      resetStores: resetAllStores,
      resetMemory: () => p.kek.clearCachedPassphrase(),
    } satisfies DestructiveSignOutDeps;
  }

  async function expectWiped(p: Awaited<ReturnType<typeof phoneWithAccountA>>) {
    // DB file gone and every store empty.
    expect(p.phone.db.fileExists).toBe(false);
    expect(p.phone.db.isOpen()).toBe(false);
    expect(p.phone.db.isEmpty()).toBe(true);
    expect(await p.phone.stores.identityStore.getLocalIdentity()).toBeNull();
    // Hardware keys gone (native + software fallback).
    expect(p.hwNative.aliases).toEqual([]);
    expect(await p.hardwareKeys.ownerOf(DSK_ALIAS)).toBeNull();
    expect(await p.hardwareKeys.ownerOf(IDENTITY_WRAP_ALIAS)).toBeNull();
    // KEK gone.
    expect(await p.kek.hasKek()).toBe(false);
    expect(await p.kek.getLockMode()).toBe("none");
    expect(p.kek.hasCachedPassphrase()).toBe(false);
    // Media gone (durable .genc + plain + tmp) and native keys cleared.
    expect(await p.files.listDurableFiles()).toEqual([]);
    expect(await p.files.listTmpFiles()).toEqual([]);
    expect(p.native.cleared).toBeGreaterThan(0);
    // Tokens + identity gone.
    expect(await p.authStore.getAccessToken()).toBeNull();
    expect(await p.authStore.getRefreshToken()).toBeNull();
    expect(await p.authStore.getUserId()).toBeNull();
    expect(await p.authStore.getDeviceId()).toBeNull();
    // Every zustand store back to its initial state, persisted copies deleted.
    expect(persisted.size).toBe(0);
    for (const store of Object.values(ALL_STORES)) {
      expect((store as unknown as { getState(): unknown }).getState()).toEqual(
        (store as unknown as { getInitialState(): unknown }).getInitialState(),
      );
    }
  }

  it("online logout leaves no SecureStore key at all", async () => {
    const p = await phoneWithAccountA();
    const result = await destructiveSignOut(depsFor(p, async () => undefined));
    expect(result).toEqual({ server: "revoked", failures: [] });
    await expectWiped(p);
    expect(stub.__keys()).toEqual([]);
  });

  it("offline logout leaves only the queued revoke token", async () => {
    const p = await phoneWithAccountA();
    const result = await destructiveSignOut(depsFor(p, async () => Promise.reject(new Error("offline"))));
    expect(result.server).toBe("queued");
    expect(result.failures).toEqual([]);
    await expectWiped(p);
    expect(stub.__keys()).toEqual([PENDING_REVOKE_KEY]);
    expect(await new SecureStorePendingRevokeStore().list()).toEqual([p.a.refreshToken]);
  });

  it("the next account on the same phone starts completely clean", { timeout: 60_000 }, async () => {
    const p = await phoneWithAccountA();
    await destructiveSignOut(depsFor(p, async () => undefined));

    // Bob creates a brand-new account on the same phone (same hardware, KEK manager, stores).
    await ensureSignalInitialized();
    const server = new FakeIdentityServer();
    const newPin = `pin-${id().slice(0, 8)}!!`;
    const cryptoKeyStore = new HardwareWrappedCryptoKeyStore(p.phone.stores.cryptoKeyStore, new IdentityKeyProtector(p.hardwareKeys));
    const b = await registerUser({
      username: "bob",
      recoveryEntropy: generateRecoveryEntropy(),
      deviceName: "phone",
      authApi: server.authApi,
      accountsApi: server.accountsApi,
      crypto: new LibSignalAdapter(p.phone.stores.identityStore, cryptoKeyStore, p.phone.stores.sessionStore),
      hardwareKeys: p.hardwareKeys,
      authStore: p.authStore,
      kekManager: p.kek,
      db: p.phone.db,
      identityStore: p.phone.stores.identityStore,
      cryptoKeyStore,
      ownIdentityStore: p.phone.stores.ownIdentityStore,
      deviceListStore: p.phone.stores.deviceListStore,
      loginOrigin: server.origin,
      appPin: newPin,
    });

    expect(b.userId).not.toBe(p.a.userId);
    expect(b.deviceId).not.toBe(p.a.deviceId);
    expect(p.phone.db.isOpen()).toBe(true);
    const local = await p.phone.stores.identityStore.getLocalIdentity();
    expect(local).toMatchObject({ userId: b.userId, deviceId: b.deviceId, username: "bob" });
    expect((await p.phone.stores.ownIdentityStore.get())?.userId).toBe(b.userId);
    expect(await p.authStore.getUserId()).toBe(b.userId);
    expect(p.phone.stores.messageStore.messages.size).toBe(0);
    expect(p.phone.stores.conversationStore.conversations.size).toBe(0);
    expect(await p.files.listDurableFiles()).toEqual([]);
    // A fresh hardware DSK (A's was deleted by the logout).
    expect((await p.hardwareKeys.securityLevel(DSK_ALIAS))?.backend).toBe("native");
  });

  it("without the wipe, B cannot be registered over A's leftover data (account guard)", async () => {
    const p = await phoneWithAccountA();
    const server = new FakeIdentityServer();
    await expect(
      registerUser({
        username: "bob",
        recoveryEntropy: generateRecoveryEntropy(),
        deviceName: "phone",
        authApi: server.authApi,
        accountsApi: server.accountsApi,
        crypto: fakeCrypto(),
        hardwareKeys: p.hardwareKeys,
        authStore: p.authStore,
        kekManager: p.kek,
        db: p.phone.db,
        identityStore: p.phone.stores.identityStore,
        cryptoKeyStore: p.phone.stores.cryptoKeyStore,
        ownIdentityStore: p.phone.stores.ownIdentityStore,
        deviceListStore: p.phone.stores.deviceListStore,
        loginOrigin: server.origin,
        appPin: p.pin,
      }),
    ).rejects.toMatchObject({ code: "PHONE_HAS_ACCOUNT" });
    expect(server.log).toEqual([]);
    expect((await p.phone.stores.identityStore.getLocalIdentity())?.username).toBe("alice");
  });
});

function fakeCrypto() {
  const key = (n: number) => new Uint8Array(32).fill(n);
  return {
    generateIdentityKeyPair: async () => ({ publicKey: key(7), privateKey: key(8) }),
    generateRegistrationId: async () => 99,
    generateSignedPreKey: async () => ({
      keyId: 1,
      publicKey: key(3),
      privateKey: key(4),
      signature: signTestBytes("sign-out-op", new Uint8Array([5])),
    }),
    generatePreKeys: async (start: number, count: number) =>
      Array.from({ length: count }, (_, i) => ({
        keyId: start + i,
        publicKey: key(6),
        privateKey: key(6),
      })),
  };
}

describe("SEC-27 destructive sign-out clears plaintext account-export temp files", () => {
  const exportDirUri = "file:///cache/gdot-account-export";

  async function seedExport(): Promise<void> {
    const fs = await import("expo-file-system");
    stubFs.__resetFileSystemStub();
    const dir = new fs.Directory(fs.Paths.cache, "gdot-account-export");
    dir.create();
    const f = new fs.File(fs.Paths.cache, "gdot-account-export", "gdot-account-export.json");
    f.create();
    f.write('{"userId":"exported"}');
  }

  async function exportDirExists(): Promise<boolean> {
    const fs = await import("expo-file-system");
    return new fs.Directory(exportDirUri).exists;
  }

  it("lists clear-account-exports right after clear-crash-reports", () => {
    const steps: readonly string[] = DESTRUCTIVE_SIGN_OUT_STEPS;
    expect(steps).toContain("clear-account-exports");
    expect(steps.indexOf("clear-account-exports")).toBe(steps.indexOf("clear-crash-reports") + 1);
  });

  it("runs the injected clearAccountExports during logout, in order", async () => {
    const { deps, calls } = recordingDeps();
    const result = await destructiveSignOut(deps);
    expect(result.failures).toEqual([]);
    expect(calls).toContain("clear-account-exports");
    expect(calls.indexOf("clear-account-exports")).toBe(calls.indexOf("clear-crash-reports") + 1);
  });

  it("by default (no injected dep) deletes cache/gdot-account-export/ on logout and on account deletion", async () => {
    await seedExport();
    expect(await exportDirExists()).toBe(true);
    const { deps } = recordingDeps({ clearAccountExports: undefined });
    const result = await destructiveSignOut(deps);
    expect(result.failures).toEqual([]);
    expect(await exportDirExists()).toBe(false);

    // SEC-22 account deletion: same local wipe, server logout skipped.
    await seedExport();
    const deletion = recordingDeps({
      clearAccountExports: undefined,
      signSelfRemoval: undefined,
      authApi: { logout: async () => undefined },
    });
    expect((await destructiveSignOut(deletion.deps)).failures).toEqual([]);
    expect(await exportDirExists()).toBe(false);
  });

  it("by default is a clean no-op when no export was ever written", async () => {
    const fs = await import("expo-file-system");
    stubFs.__resetFileSystemStub();
    const { deps } = recordingDeps({ clearAccountExports: undefined });
    expect((await destructiveSignOut(deps)).failures).toEqual([]);
  });

  it("duress / wrong-PIN wipe (wipeAfterFailedPins) clears account exports too", async () => {
    const { wipeAfterFailedPins } = await import("@/lib/session/attempt-wipe");
    await seedExport();
    const { deps } = recordingDeps({ clearAccountExports: undefined });
    expect((await wipeAfterFailedPins(deps)).failures).toEqual([]);
    expect(await exportDirExists()).toBe(false);
  });

  it("still clears account exports when earlier steps fail", async () => {
    const { deps, calls } = recordingDeps({
      db: { deleteDatabase: async () => Promise.reject(new Error("database is locked")) },
      wipeMedia: async () => Promise.reject(new Error("EBUSY")),
      clearCrashReports: async () => Promise.reject(new Error("crash wipe failed")),
    });
    const result = await destructiveSignOut(deps);
    expect(result.failures.map((f) => f.step)).toEqual(["delete-database", "wipe-media", "clear-crash-reports"]);
    expect(calls).toContain("clear-account-exports");
    expect(calls).toContain("lock");
  });

  it("a failing account-export cleanup is recorded and never stops the later steps", async () => {
    const { deps, calls } = recordingDeps({
      clearAccountExports: async () => {
        throw new Error("export cleanup failed");
      },
    });
    const result = await destructiveSignOut(deps);
    expect(result.failures).toEqual([{ step: "clear-account-exports", error: "export cleanup failed" }]);
    for (const s of ["clear-secure-store", "reset-stores", "reset-memory", "lock"]) {
      expect(calls).toContain(s);
    }
  });

  it("a failing default cleanup (filesystem error) is recorded under clear-account-exports", async () => {
    const fs = await import("expo-file-system");
    await seedExport();
    const spy = vi.spyOn(fs.Directory.prototype, "delete").mockImplementation(() => {
      throw new Error("EACCES");
    });
    try {
      const { deps, calls } = recordingDeps({ clearAccountExports: undefined });
      const result = await destructiveSignOut(deps);
      expect(result.failures).toEqual([{ step: "clear-account-exports", error: "EACCES" }]);
      expect(calls).toContain("clear-secure-store");
    } finally {
      spy.mockRestore();
      stubFs.__resetFileSystemStub();
    }
  });
});
