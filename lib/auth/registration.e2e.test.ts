/**
 * Registration + sign-in E2E over the real client HTTP stack (ApiClient → AuthApi / AccountsApi →
 * httpFetch), with httpFetch routed to an in-process fake identity server that validates device
 * lists and challenge signatures like the real one. Each test: fresh phone, server, recovery code.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as SecureStore from "expo-secure-store";
import { __resetBiometricStub, __setBiometricStub, SecurityLevel } from "expo-local-authentication";

import { AccountsApi } from "@/lib/api/accounts-api";
import { ApiClient } from "@/lib/api/api-client";
import { AuthApi } from "@/lib/api/auth-api";
import { DevicesApi } from "@/lib/api/devices-api";
import { httpFetch } from "@/lib/api/http-fetch";
import { createChallengeReauthenticator, registerUser, signInOnThisPhone } from "@/lib/auth/registration";
import { ensureSignalInitialized } from "@/lib/crypto/init-signal";
import { LibSignalAdapter } from "@/lib/crypto/libsignal-adapter";
import { KekManager } from "@/lib/db/kek-manager";
import { HardwareKeys } from "@/lib/identity/hardware-keys";
import { HardwareWrappedCryptoKeyStore, IdentityKeyProtector } from "@/lib/identity/identity-key-protector";
import { generateRecoveryEntropy } from "@/lib/identity/recovery-code";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import { MemoryAuthStore } from "@/lib/session/memory-auth-store";
import { FakeIdentityServer } from "@/lib/test/fake-identity-server";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";
import { createMemoryPhone } from "@/lib/test/memory-phone";
import { useFastPinKdf, useRealPinKdf } from "@/lib/test/fast-pin-kdf";

vi.mock("@/lib/api/http-fetch", () => ({ httpFetch: vi.fn() }));

const BASE = "http://api.test/v1";
const httpFetchMock = vi.mocked(httpFetch);

function setup() {
  const server = new FakeIdentityServer();
  httpFetchMock.mockImplementation((url, init) => server.handle(url, init) as never);
  const phone = createMemoryPhone();
  const hardwareKeys = new HardwareKeys({ native: new MemoryNativeKeyBackend("STRONGBOX"), software: new SoftwareKeyBackend(new MemorySecretStorage()) });
  const cryptoKeyStore = new HardwareWrappedCryptoKeyStore(phone.stores.cryptoKeyStore, new IdentityKeyProtector(hardwareKeys));
  const authStore = new MemoryAuthStore();
  const client = new ApiClient(authStore, BASE);
  const deps = {
    authApi: new AuthApi(client),
    accountsApi: new AccountsApi(client),
    crypto: new LibSignalAdapter(phone.stores.identityStore, cryptoKeyStore, phone.stores.sessionStore),
    hardwareKeys,
    authStore,
    kekManager: new KekManager(),
    db: phone.db,
    identityStore: phone.stores.identityStore,
    cryptoKeyStore,
    ownIdentityStore: phone.stores.ownIdentityStore,
    deviceListStore: phone.stores.deviceListStore,
    loginOrigin: server.origin,
  };
  return { server, phone, client, deps, authStore };
}

const calls = () => httpFetchMock.mock.calls.map(([url, init]) => `${init.method} ${new URL(url).pathname}`);

// Real Argon2id takes seconds per PIN on a busy machine and pushed these tests past the 5 s
// timeout; the real KDF has its own tests (pin-argon2, kek-manager-argon2).
beforeEach(() => {
  useFastPinKdf();
});

afterEach(() => {
  useRealPinKdf();
});

describe("registration over HTTP (E2E with fake identity server)", () => {
  beforeEach(async () => {
    await ensureSignalInitialized();
    httpFetchMock.mockReset();
    (SecureStore as { __resetSecureStoreStub?: () => void }).__resetSecureStoreStub?.();
    __resetBiometricStub();
    (SecureStore as { __setCanUseBiometricAuthentication?: (v: boolean) => void }).__setCanUseBiometricAuthentication?.(false);
    __setBiometricStub({ enrolled: false, level: SecurityLevel.NONE });
  });

  it("username → POST /accounts (signed list v1 + bundle) → challenge → verify; no password field anywhere", async () => {
    const { server, deps } = setup();
    const pin = `pin-${crypto.randomUUID().slice(0, 8)}!!`;
    const username = `e2e_${crypto.randomUUID().slice(0, 8)}`;
    const auth = await registerUser({ ...deps, username, recoveryEntropy: generateRecoveryEntropy(), deviceName: "Phone", appPin: pin });
    expect(calls()).toEqual(["POST /v1/accounts", "POST /v1/auth/challenge", "POST /v1/auth/verify"]);
    const createBody = JSON.parse(httpFetchMock.mock.calls[0]![1].body as string);
    expect(Object.keys(createBody).sort()).toEqual(["device", "signedDeviceListBase64", "username"]);
    expect(createBody.device.oneTimePreKeys.length).toBe(50);
    expect(createBody.device.deviceId).toBe(auth.deviceId);
    for (const [, init] of httpFetchMock.mock.calls) expect(String(init.body ?? "")).not.toMatch(/password/i);
    expect(server.chain(auth.userId)).toHaveLength(1);
  });

  it("does not touch the network when the app lock needs a PIN first", async () => {
    const { deps } = setup();
    await expect(
      registerUser({ ...deps, username: `x_${crypto.randomUUID().slice(0, 6)}`, recoveryEntropy: generateRecoveryEntropy(), deviceName: "e2e" }),
    ).rejects.toMatchObject({ name: "AppAuthError", code: "PIN_REQUIRED" });
    expect(httpFetchMock).not.toHaveBeenCalled();
  });

  it("409 username taken surfaces as ApiError 409 and creates nothing on the phone", { timeout: 60_000 }, async () => {
    const { server, deps, phone } = setup();
    const taken = `t_${crypto.randomUUID().slice(0, 8)}`;
    // Someone else owns the name (registered directly on the fake server).
    const other = setup();
    httpFetchMock.mockImplementation((url, init) => server.handle(url, init) as never);
    await registerUser({ ...other.deps, accountsApi: deps.accountsApi, authApi: deps.authApi, username: taken, recoveryEntropy: generateRecoveryEntropy(), deviceName: "o", appPin: "other-pin-123!" });
    (SecureStore as { __resetSecureStoreStub?: () => void }).__resetSecureStoreStub?.();
    await expect(
      registerUser({ ...deps, username: taken, recoveryEntropy: generateRecoveryEntropy(), deviceName: "p", appPin: "mine-pin-456!" }),
    ).rejects.toMatchObject({ status: 409 });
    expect(await phone.stores.identityStore.getLocalIdentity()).toBeNull();
  });

  it("sign in on this phone after the session is gone: challenge → verify, then authed calls work", async () => {
    const { deps, client, authStore, phone } = setup();
    const pin = `pin-${crypto.randomUUID().slice(0, 8)}!!`;
    const first = await registerUser({ ...deps, username: `s_${crypto.randomUUID().slice(0, 8)}`, recoveryEntropy: generateRecoveryEntropy(), deviceName: "p", appPin: pin });
    await authStore.clear();
    await phone.db.close();
    deps.kekManager.clearCachedPassphrase();
    httpFetchMock.mockClear();
    const again = await signInOnThisPhone({ ...deps, appPin: pin });
    expect(again.deviceId).toBe(first.deviceId);
    expect(calls()).toEqual(["POST /v1/auth/challenge", "POST /v1/auth/verify"]);
    expect(await new DevicesApi(client).listMyDevices()).toEqual([]);
  });

  it("ApiClient: rejected refresh → challenge re-login → the original request succeeds", async () => {
    const { server, deps, client, authStore } = setup();
    const pin = `pin-${crypto.randomUUID().slice(0, 8)}!!`;
    const auth = await registerUser({ ...deps, username: `r_${crypto.randomUUID().slice(0, 8)}`, recoveryEntropy: generateRecoveryEntropy(), deviceName: "p", appPin: pin });
    client.setReauthenticator(createChallengeReauthenticator(deps));
    // Server forgets both tokens (e.g. refresh family revoked after a reuse alarm on another path).
    server.liveAccess.delete(auth.accessToken);
    server.liveRefresh.delete(auth.refreshToken);
    httpFetchMock.mockClear();
    expect(await new DevicesApi(client).listMyDevices()).toEqual([]);
    expect(calls()).toEqual([
      "GET /v1/devices/me",
      "POST /v1/auth/refresh",
      "POST /v1/auth/challenge",
      "POST /v1/auth/verify",
      "GET /v1/devices/me",
    ]);
    expect(await authStore.getAccessToken()).not.toBe(auth.accessToken);
    expect(await authStore.getDeviceId()).toBe(auth.deviceId);
  });

  it("ApiClient: without a usable re-login (app locked) the session expires as before", async () => {
    const { server, deps, client, authStore } = setup();
    const auth = await registerUser({ ...deps, username: `l_${crypto.randomUUID().slice(0, 8)}`, recoveryEntropy: generateRecoveryEntropy(), deviceName: "p", appPin: "locked-pin-789!" });
    client.setReauthenticator(createChallengeReauthenticator({ ...deps, isUnlocked: () => false }));
    let expired = 0;
    authStore.onSessionExpired(() => expired++);
    server.liveAccess.delete(auth.accessToken);
    server.liveRefresh.delete(auth.refreshToken);
    httpFetchMock.mockClear();
    await expect(new DevicesApi(client).listMyDevices()).rejects.toMatchObject({ status: 401 });
    expect(expired).toBe(1);
    expect(calls()).not.toContain("POST /v1/auth/challenge");
  });

  it("ApiClient: a network failure on refresh does NOT trigger a re-login", async () => {
    const { server, deps, client } = setup();
    const auth = await registerUser({ ...deps, username: `n_${crypto.randomUUID().slice(0, 8)}`, recoveryEntropy: generateRecoveryEntropy(), deviceName: "p", appPin: "net-pin-1234!" });
    client.setReauthenticator(createChallengeReauthenticator(deps));
    server.liveAccess.delete(auth.accessToken);
    httpFetchMock.mockImplementation(async (url, init) => {
      if (new URL(url).pathname.endsWith("/auth/refresh")) throw new Error("offline");
      return server.handle(url, init) as never;
    });
    httpFetchMock.mockClear();
    await expect(new DevicesApi(client).listMyDevices()).rejects.toMatchObject({ status: 401 });
    expect(calls()).not.toContain("POST /v1/auth/challenge");
  });
});
