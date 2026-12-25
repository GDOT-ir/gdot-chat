/**
 * Registration must not depend on the global `crypto.randomUUID`, which Hermes lacks
 * ("Registration failed: crypto.randomUUID is not a function"). account-setup.ts uses
 * randomUUID from @/lib/crypto/random-id (expo-crypto). Every test builds its own phone
 * (memory stores, simulated hardware, real libsignal) and its own fake identity server.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { registerUser } from "@/lib/auth/registration";
import { ensureSignalInitialized } from "@/lib/crypto/init-signal";
import { LibSignalAdapter } from "@/lib/crypto/libsignal-adapter";
import { KekManager } from "@/lib/db/kek-manager";
import { createMikAccount, prepareDevice } from "@/lib/identity/account-setup";
import { HardwareKeys } from "@/lib/identity/hardware-keys";
import { HardwareWrappedCryptoKeyStore, IdentityKeyProtector } from "@/lib/identity/identity-key-protector";
import { generateRecoveryEntropy } from "@/lib/identity/recovery-code";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import { MemoryAuthStore } from "@/lib/session/memory-auth-store";
import { FakeIdentityServer } from "@/lib/test/fake-identity-server";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";
import { hideGlobalRandomUUID, UUID_V4 } from "@/lib/test/hide-global-random-uuid";
import { createMemoryPhone } from "@/lib/test/memory-phone";
import { useFastPinKdf, useRealPinKdf } from "@/lib/test/fast-pin-kdf";

function newPhone(server: FakeIdentityServer) {
  const phone = createMemoryPhone();
  const hardwareKeys = new HardwareKeys({
    native: new MemoryNativeKeyBackend("SE"),
    software: new SoftwareKeyBackend(new MemorySecretStorage()),
  });
  const cryptoKeyStore = new HardwareWrappedCryptoKeyStore(phone.stores.cryptoKeyStore, new IdentityKeyProtector(hardwareKeys));
  const deps = {
    authApi: server.authApi,
    accountsApi: server.accountsApi,
    crypto: new LibSignalAdapter(phone.stores.identityStore, cryptoKeyStore, phone.stores.sessionStore),
    hardwareKeys,
    authStore: new MemoryAuthStore(),
    kekManager: new KekManager(),
    db: phone.db,
    identityStore: phone.stores.identityStore,
    cryptoKeyStore,
    ownIdentityStore: phone.stores.ownIdentityStore,
    deviceListStore: phone.stores.deviceListStore,
    loginOrigin: "gdot-chat",
  };
  return { phone, hardwareKeys, deps };
}

const unique = () => Math.random().toString(36).slice(2, 10);

// Real Argon2id takes seconds per PIN on a busy machine and pushed these tests past the 5 s
// timeout; the real KDF has its own tests (pin-argon2, kek-manager-argon2).
beforeEach(() => {
  useFastPinKdf();
});

afterEach(() => {
  useRealPinKdf();
});

describe("account setup without global crypto.randomUUID (Hermes)", () => {
  let restore: (() => void) | undefined;

  beforeEach(async () => {
    await ensureSignalInitialized();
    restore = hideGlobalRandomUUID();
    expect(typeof (globalThis.crypto as { randomUUID?: unknown }).randomUUID).toBe("undefined");
  });

  afterEach(() => {
    restore?.();
    restore = undefined;
    expect(typeof globalThis.crypto.randomUUID).toBe("function");
  });

  it("prepareDevice succeeds and returns a UUIDv4 device id", async () => {
    const p = newPhone(new FakeIdentityServer());
    const device = await prepareDevice({ engine: p.deps.crypto, hardwareKeys: p.hardwareKeys });
    expect(device.deviceId).toMatch(UUID_V4);
    expect(device.bundle.deviceId).toBe(device.deviceId);
  });

  it("createMikAccount succeeds and returns a UUIDv4 account id", async () => {
    const server = new FakeIdentityServer();
    const p = newPhone(server);
    const device = await prepareDevice({ engine: p.deps.crypto, hardwareKeys: p.hardwareKeys });
    const created = await createMikAccount({
      username: `uuid_${unique()}`,
      recoveryEntropy: generateRecoveryEntropy(),
      deviceName: "Pixel",
      device,
      accountsApi: server.accountsApi,
    });
    expect(created.accountId).toMatch(UUID_V4);
  });

  it("registerUser (the registration screen's flow) succeeds with UUIDv4 device and account ids", async () => {
    const server = new FakeIdentityServer();
    const p = newPhone(server);
    const auth = await registerUser({
      ...p.deps,
      username: `uuid_${unique()}`,
      recoveryEntropy: generateRecoveryEntropy(),
      deviceName: "Pixel",
      appPin: `pin-${unique()}!!`,
    });
    expect(auth.deviceId).toMatch(UUID_V4);
    const own = (await p.phone.stores.ownIdentityStore.get())!;
    expect(own.accountId).toMatch(UUID_V4);
    expect(own.deviceId).toBe(auth.deviceId);
  });
});
