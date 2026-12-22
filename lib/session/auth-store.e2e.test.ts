import { beforeEach, describe, expect, it } from "vitest";
import * as SecureStore from "expo-secure-store";
import { AuthStore } from "@/lib/session/auth-store";

/**
 * E2E-style: full split-scope token lifecycle across unlock -> set -> lock -> notify-only -> unlock -> clear.
 * Uses random ids and a random KEK (no hardcoded secrets).
 */
describe("AuthStore split-scope token lifecycle (E2E)", () => {
  beforeEach(() => {
    (SecureStore as { __resetSecureStoreStub?: () => void }).__resetSecureStoreStub?.();
  });

  it("round-trips KEK-sealed full tokens + SecureStore notify token across lock/unlock and clears both", async () => {
    const kek = crypto.randomUUID() + crypto.randomUUID();
    const store = new AuthStore();
    const auth = {
      accessToken: "atk." + crypto.randomUUID() + "." + crypto.randomUUID(),
      refreshToken: "rtk." + crypto.randomUUID() + "." + crypto.randomUUID(),
      accessTokenExpiresAt: new Date(Date.now() + 120_000).toISOString(),
      notifyToken: "ntk." + crypto.randomUUID() + "." + crypto.randomUUID(),
      notifyTokenExpiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      userId: crypto.randomUUID(),
      deviceId: crypto.randomUUID(),
    };

    await store.unlock(kek);
    await store.setTokens(auth);
    expect(await store.isLoggedIn()).toBe(true);
    expect(await store.getAccessToken()).toBe(auth.accessToken);
    expect(await store.getRefreshToken()).toBe(auth.refreshToken);
    expect(await store.getNotifyToken()).toBe(auth.notifyToken);
    expect(await store.getUserId()).toBe(auth.userId);
    expect(await store.getDeviceId()).toBe(auth.deviceId);

    // Lock clears full tokens while keeping notify token readable for background sync.
    store.lock();
    expect(await store.isLoggedIn()).toBe(true);
    expect(await store.getAccessToken()).toBeNull();
    expect(await store.getRefreshToken()).toBeNull();
    expect(await store.getNotifyToken()).toBe(auth.notifyToken);

    // Unlock restores full tokens from KEK-sealed blob.
    await store.unlock(kek);
    expect(await store.getAccessToken()).toBe(auth.accessToken);
    expect(await store.getRefreshToken()).toBe(auth.refreshToken);

    // Clear wipes everything.
    await store.clear();
    expect(await store.getRefreshToken()).toBeNull();
    expect(await store.getNotifyToken()).toBeNull();
    expect(await store.isLoggedIn()).toBe(false);
  });
});
