import { beforeEach, describe, expect, it } from "vitest";

import * as SecureStore from "expo-secure-store";

import {
  AuthStore,
  NOTIFY_TOKEN_SECURE_STORE_OPTIONS,
  REFRESH_TOKEN_SECURE_STORE_OPTIONS,
} from "@/lib/session/auth-store";

const TEST_KEK = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const OTHER_KEK = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";

function makeAuth() {
  return {
    accessToken: "full.access." + crypto.randomUUID(),
    refreshToken: "full.refresh." + crypto.randomUUID(),
    accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    notifyToken: "notify.jwt." + crypto.randomUUID(),
    notifyTokenExpiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    userId: crypto.randomUUID(),
    deviceId: crypto.randomUUID(),
  };
}

describe("AuthStore split-scope & KEK protection (N4-09 Option 3)", () => {
  beforeEach(() => {
    (SecureStore as { __resetSecureStoreStub?: () => void }).__resetSecureStoreStub?.();
  });

  it("encrypts full tokens behind KEK (never plaintext in SecureStore) while keeping notify token readable when locked", async () => {
    const store = new AuthStore();
    const auth = makeAuth();

    await store.unlock(TEST_KEK);
    await store.setTokens(auth);

    // Full tokens must NEVER appear in plaintext SecureStore keys.
    expect(await SecureStore.getItemAsync("gdot.auth.access")).toBeNull();
    expect(await SecureStore.getItemAsync("gdot.auth.refresh")).toBeNull();
    expect(await SecureStore.getItemAsync("gdot.auth.accessExpires")).toBeNull();

    // Sealed blob must exist and NOT contain plaintext tokens.
    const sealedRaw = await SecureStore.getItemAsync("gdot.auth.sealed");
    expect(sealedRaw).not.toBeNull();
    expect(sealedRaw).not.toContain(auth.accessToken);
    expect(sealedRaw).not.toContain(auth.refreshToken);

    const sealedOpts = (
      SecureStore as {
        __getLastOptions?: (k: string) => { keychainAccessible?: number; requireAuthentication?: boolean };
      }
    ).__getLastOptions?.("gdot.auth.sealed");
    expect(sealedOpts?.keychainAccessible).toBe(REFRESH_TOKEN_SECURE_STORE_OPTIONS.keychainAccessible);
    expect(sealedOpts?.requireAuthentication).toBeUndefined();

    // Notify token is stored separately in SecureStore for background wake alerts while locked.
    const notifyOpts = (
      SecureStore as {
        __getLastOptions?: (k: string) => { keychainAccessible?: number; requireAuthentication?: boolean };
      }
    ).__getLastOptions?.("gdot.auth.notify");
    expect(notifyOpts?.keychainAccessible).toBe(NOTIFY_TOKEN_SECURE_STORE_OPTIONS.keychainAccessible);
    expect(notifyOpts?.requireAuthentication).toBeUndefined();

    // While unlocked, full tokens are readable.
    expect(await store.getAccessToken()).toBe(auth.accessToken);
    expect(await store.getRefreshToken()).toBe(auth.refreshToken);
    expect(await store.getNotifyToken()).toBe(auth.notifyToken);

    // On lock: full tokens are cleared from memory and unreadable; notify token remains readable.
    store.lock();
    expect(store.isUnlocked()).toBe(false);
    expect(await store.getAccessToken()).toBeNull();
    expect(await store.getRefreshToken()).toBeNull();
    expect(await store.getAccessTokenExpiresAt()).toBeNull();
    expect(await store.getNotifyToken()).toBe(auth.notifyToken);
    // App still knows a session exists while locked so it routes to /lock instead of /login.
    expect(await store.isLoggedIn()).toBe(true);

    // Unlocking with the wrong KEK cannot decrypt full tokens.
    const wrongStore = new AuthStore();
    await wrongStore.unlock(OTHER_KEK);
    expect(await wrongStore.getAccessToken()).toBeNull();
    expect(await wrongStore.getRefreshToken()).toBeNull();

    // Unlocking with the right KEK restores full tokens.
    const freshStore = new AuthStore();
    await freshStore.unlock(TEST_KEK);
    expect(await freshStore.getAccessToken()).toBe(auth.accessToken);
    expect(await freshStore.getRefreshToken()).toBe(auth.refreshToken);
    expect(await freshStore.getNotifyToken()).toBe(auth.notifyToken);
  });

  it("migrates legacy plaintext SecureStore tokens into KEK-sealed storage on first unlock and deletes legacy keys", async () => {
    const legacyAccess = "legacy.access." + crypto.randomUUID();
    const legacyRefresh = "legacy.refresh." + crypto.randomUUID();
    const legacyExpires = new Date(Date.now() + 120_000).toISOString();

    await SecureStore.setItemAsync("gdot.auth.access", legacyAccess);
    await SecureStore.setItemAsync("gdot.auth.refresh", legacyRefresh);
    await SecureStore.setItemAsync("gdot.auth.accessExpires", legacyExpires);

    const store = new AuthStore();
    // Before unlock: isLoggedIn detects legacy session, but full tokens are not exposed while locked.
    expect(await store.isLoggedIn()).toBe(true);
    expect(await store.getAccessToken()).toBeNull();
    expect(await store.getRefreshToken()).toBeNull();

    // First unlock migrates and deletes legacy plaintext keys.
    await store.unlock(TEST_KEK);
    expect(await store.getAccessToken()).toBe(legacyAccess);
    expect(await store.getRefreshToken()).toBe(legacyRefresh);
    expect(await store.getAccessTokenExpiresAt()).toBe(legacyExpires);

    expect(await SecureStore.getItemAsync("gdot.auth.access")).toBeNull();
    expect(await SecureStore.getItemAsync("gdot.auth.refresh")).toBeNull();
    expect(await SecureStore.getItemAsync("gdot.auth.accessExpires")).toBeNull();

    const sealed = await SecureStore.getItemAsync("gdot.auth.sealed");
    expect(sealed).not.toBeNull();
    expect(sealed).not.toContain(legacyAccess);
    expect(sealed).not.toContain(legacyRefresh);
  });

  it("holds pre-PIN tokens in memory only until unlock() seals them, never writing plaintext to SecureStore", async () => {
    const store = new AuthStore();
    const auth = makeAuth();

    // setTokens called before unlock (pre-PIN onboarding)
    await store.setTokens(auth);
    expect(await SecureStore.getItemAsync("gdot.auth.access")).toBeNull();
    expect(await SecureStore.getItemAsync("gdot.auth.refresh")).toBeNull();
    expect(await SecureStore.getItemAsync("gdot.auth.sealed")).toBeNull();
    expect(await store.getAccessToken()).toBe(auth.accessToken);
    expect(await store.getNotifyToken()).toBe(auth.notifyToken);

    // Once PIN/KEK is established, unlock() seals the in-memory tokens.
    await store.unlock(TEST_KEK);
    const sealed = await SecureStore.getItemAsync("gdot.auth.sealed");
    expect(sealed).not.toBeNull();
    expect(sealed).not.toContain(auth.accessToken);

    // Survives lock -> unlock cycle now.
    store.lock();
    expect(await store.getAccessToken()).toBeNull();
    await store.unlock(TEST_KEK);
    expect(await store.getAccessToken()).toBe(auth.accessToken);
    expect(await store.getRefreshToken()).toBe(auth.refreshToken);
  });

  it("clears both KEK-sealed full tokens and notify token on clear() (sign-out / duress wipe)", async () => {
    const store = new AuthStore();
    const auth = makeAuth();
    await store.unlock(TEST_KEK);
    await store.setTokens(auth);

    await store.clear();
    expect(store.isUnlocked()).toBe(false);
    expect(await store.getAccessToken()).toBeNull();
    expect(await store.getRefreshToken()).toBeNull();
    expect(await store.getNotifyToken()).toBeNull();
    expect(await store.isLoggedIn()).toBe(false);
    expect(await SecureStore.getItemAsync("gdot.auth.sealed")).toBeNull();
    expect(await SecureStore.getItemAsync("gdot.auth.notify")).toBeNull();
    expect(await SecureStore.getItemAsync("gdot.auth.notifyExpires")).toBeNull();
  });
});
