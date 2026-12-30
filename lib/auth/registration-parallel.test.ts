import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as SecureStore from "expo-secure-store";
import {
  __resetBiometricStub,
  __setBiometricStub,
  SecurityLevel,
} from "expo-local-authentication";

import { registerUser, type RegisterUserParams } from "@/lib/auth/registration";
import { ensureSignalInitialized } from "@/lib/crypto/init-signal";
import { LibSignalAdapter } from "@/lib/crypto/libsignal-adapter";
import { NodeLibSignalProvider } from "@/lib/crypto/providers/node-libsignal-provider";
import type { RegistrationKeyBundle } from "@/lib/crypto/types";
import { KekManager } from "@/lib/db/kek-manager";
import { DSK_ALIAS, HardwareKeys } from "@/lib/identity/hardware-keys";
import { HardwareWrappedCryptoKeyStore, IdentityKeyProtector } from "@/lib/identity/identity-key-protector";
import { generateRecoveryEntropy } from "@/lib/identity/recovery-code";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import { appLockStore } from "@/lib/session/app-lock-store";
import { PreKeyManager } from "@/lib/crypto/pre-key-manager";
import { SignalService } from "@/lib/crypto/signal-service";
import { MemoryAuthStore } from "@/lib/session/memory-auth-store";
import { FakeIdentityServer } from "@/lib/test/fake-identity-server";
import { useFastPinKdf, useRealPinKdf } from "@/lib/test/fast-pin-kdf";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";
import { createMemoryPhone } from "@/lib/test/memory-phone";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fixture() {
  const server = new FakeIdentityServer();
  const phone = createMemoryPhone();
  const hardwareKeys = new HardwareKeys({
    native: new MemoryNativeKeyBackend("SE"),
    software: new SoftwareKeyBackend(new MemorySecretStorage()),
  });
  const cryptoKeyStore = new HardwareWrappedCryptoKeyStore(
    phone.stores.cryptoKeyStore,
    new IdentityKeyProtector(hardwareKeys),
  );
  const provider = new NodeLibSignalProvider();
  const cryptoEngine = new LibSignalAdapter(phone.stores.identityStore, cryptoKeyStore, phone.stores.sessionStore, { provider });
  const bundles: RegistrationKeyBundle[] = [];
  const generate = cryptoEngine.generateRegistrationKeyBundle.bind(cryptoEngine);
  vi.spyOn(cryptoEngine, "generateRegistrationKeyBundle").mockImplementation(async (count, signal) => {
    const bundle = await generate(count, signal);
    bundles.push(bundle);
    return bundle;
  });
  const kekManager = new KekManager();
  const params: RegisterUserParams = {
    username: "parallel_" + crypto.randomUUID().slice(0, 8),
    recoveryEntropy: generateRecoveryEntropy(),
    deviceName: "Test phone",
    appPin: "pin-" + crypto.randomUUID().slice(0, 8) + "!!",
    authApi: server.authApi,
    accountsApi: server.accountsApi,
    crypto: cryptoEngine,
    hardwareKeys,
    authStore: new MemoryAuthStore(),
    kekManager,
    db: phone.db,
    identityStore: phone.stores.identityStore,
    cryptoKeyStore,
    ownIdentityStore: phone.stores.ownIdentityStore,
    deviceListStore: phone.stores.deviceListStore,
    loginOrigin: "gdot-chat",
  };
  return { server, phone, hardwareKeys, provider, cryptoEngine, bundles, kekManager, params };
}

function secrets(bundle: RegistrationKeyBundle): Uint8Array[] {
  return [
    bundle.identity.privateKey,
    bundle.signedPreKey.privateKey,
    ...bundle.oneTimePreKeys.map((k) => k.privateKey),
    ...bundle.kyberPreKeys.map((k) => k.record),
  ];
}

function expectWiped(bundle: RegistrationKeyBundle | undefined) {
  expect(bundle).toBeDefined();
  for (const bytes of secrets(bundle!)) {
    expect(bytes.every((b) => b === 0)).toBe(true);
  }
}

beforeEach(async () => {
  useFastPinKdf();
  await ensureSignalInitialized();
  (SecureStore as { __resetSecureStoreStub?: () => void; __setCanUseBiometricAuthentication?: (v: boolean) => void })
    .__resetSecureStoreStub?.();
  (SecureStore as { __setCanUseBiometricAuthentication?: (v: boolean) => void }).__setCanUseBiometricAuthentication?.(false);
  __resetBiometricStub();
  __setBiometricStub({ enrolled: false, level: SecurityLevel.NONE });
});

afterEach(() => {
  vi.restoreAllMocks();
  useRealPinKdf();
});

describe("parallel registration setup", () => {
  it("starts Signal and hardware key generation while PIN derivation is pending, and persists only after the DB opens", async () => {
    const f = fixture();
    const kekGate = deferred();
    const kekStarted = deferred();
    const originalKek = f.kekManager.createKek.bind(f.kekManager);
    vi.spyOn(f.kekManager, "createKek").mockImplementation(async (...args) => {
      kekStarted.resolve();
      await kekGate.promise;
      return originalKek(...args);
    });
    const create = vi.spyOn(f.server.accountsApi, "createAccount");
    const registration = registerUser(f.params);

    try {
      await kekStarted.promise;
      await vi.waitFor(async () => {
        expect(f.bundles).toHaveLength(1);
        expect(await f.hardwareKeys.ownerOf(DSK_ALIAS)).not.toBeNull();
      });
      expect(f.phone.db.isOpen()).toBe(false);
      expect(create).not.toHaveBeenCalled();
      expect(f.bundles[0]!.identity.privateKey.some((b) => b !== 0)).toBe(true);
    } finally {
      kekGate.resolve();
    }

    await registration;
    expect(create).toHaveBeenCalledTimes(1);
    const stored = await f.params.cryptoKeyStore.getIdentityPrivateKey();
    expect(stored?.some((b) => b !== 0)).toBe(true);
    const oneTime = [...f.phone.stores.cryptoKeyStore.oneTime.values()];
    expect(oneTime).toHaveLength(50);
    expect(oneTime.every((k) => k.privateKey.some((b) => b !== 0))).toBe(true);
    expect(f.phone.stores.cryptoKeyStore.kyber.size).toBe(11);
    const provider = f.provider;
    const identity = (await f.phone.stores.identityStore.getLocalIdentity())!;
    const signed = (await f.phone.stores.cryptoKeyStore.getSignedPreKey(1))!;
    expect(await provider.xeddsaVerify(identity.identityKeyPublic, signed.publicKey, signed.signature)).toBe(true);
  });

  it("starts key generation before the database finishes opening", async () => {
    const f = fixture();
    const dbGate = deferred();
    const dbStarted = deferred();
    const originalDelete = f.phone.db.deleteDatabase.bind(f.phone.db);
    vi.spyOn(f.phone.db, "deleteDatabase").mockImplementation(async () => {
      dbStarted.resolve();
      await dbGate.promise;
      return originalDelete();
    });
    const registration = registerUser(f.params);
    try {
      await dbStarted.promise;
      await vi.waitFor(() => expect(f.bundles).toHaveLength(1));
      expect(f.phone.db.isOpen()).toBe(false);
    } finally {
      dbGate.resolve();
    }
    await registration;
    expect(await f.phone.stores.identityStore.getLocalIdentity()).not.toBeNull();
  });

  it.each(["kek", "db"] as const)("wipes generated keys after a %s failure and allows retry", async (stage) => {
    const f = fixture();
    const failure = new Error(stage + " failure " + crypto.randomUUID());
    const failAfterKeys = async () => {
      await vi.waitFor(async () => {
        expect(f.bundles).toHaveLength(1);
        expect(await f.hardwareKeys.ownerOf(DSK_ALIAS)).not.toBeNull();
      });
      throw failure;
    };
    if (stage === "kek") {
      vi.spyOn(f.kekManager, "createKek").mockImplementationOnce(failAfterKeys);
    } else {
      vi.spyOn(f.phone.db, "deleteDatabase").mockImplementationOnce(failAfterKeys);
    }
    await expect(registerUser(f.params)).rejects.toBe(failure);
    expectWiped(f.bundles[0]);
    expect(await f.hardwareKeys.ownerOf(DSK_ALIAS)).toBeNull();
    expect(f.server.log).toEqual([]);

    await expect(registerUser(f.params)).resolves.toMatchObject({ deviceId: expect.any(String) });
    expect(f.bundles).toHaveLength(2);
    expect(await f.phone.stores.identityStore.getLocalIdentity()).not.toBeNull();
  });

  it.each(["kek", "db", "signal", "signing"] as const)(
    "preserves an immediate %s error, cleans up, and allows retry",
    async (stage) => {
      const f = fixture();
      const failure = new Error(stage + " immediate failure " + crypto.randomUUID());
      const failImmediately = () => {
        throw failure;
      };
      if (stage === "kek") {
        vi.spyOn(f.kekManager, "hasKek").mockImplementationOnce(async () => false);
        vi.spyOn(f.kekManager, "createKek").mockImplementationOnce(failImmediately);
      } else if (stage === "db") {
        vi.spyOn(f.phone.db, "deleteDatabase").mockImplementationOnce(failImmediately);
      } else if (stage === "signal") {
        vi.mocked(f.cryptoEngine.generateRegistrationKeyBundle).mockImplementationOnce(failImmediately);
      } else {
        vi.spyOn(f.hardwareKeys, "ownerOf").mockImplementationOnce(failImmediately);
      }

      await expect(registerUser(f.params)).rejects.toBe(failure);
      for (const bundle of f.bundles) expectWiped(bundle);
      await vi.waitFor(async () => expect(await f.hardwareKeys.ownerOf(DSK_ALIAS)).toBeNull());
      expect(f.server.log).toEqual([]);
      await expect(registerUser(f.params)).resolves.toMatchObject({ deviceId: expect.any(String) });
    },
  );

  it("preserves a pre-aborted registration as canceled and generates no keys", async () => {
    const f = fixture();
    const controller = new AbortController();
    controller.abort();
    await expect(registerUser({ ...f.params, signal: controller.signal })).rejects.toMatchObject({
      name: "AbortError",
      message: "Registration was canceled",
    });
    expect(f.cryptoEngine.generateRegistrationKeyBundle).not.toHaveBeenCalled();
    expect(await f.hardwareKeys.ownerOf(DSK_ALIAS)).toBeNull();
    expect(f.server.log).toEqual([]);
  });

  it("waits for in-flight local setup when key generation fails, then cleans up and retries", async () => {
    const f = fixture();
    const failure = new Error("key generation " + crypto.randomUUID());
    const partial = {
      kyber: null as Uint8Array | null,
    };
    const identityKeys: Uint8Array[] = [];
    const originalIdentity = f.provider.generateIdentityKeyPair.bind(f.provider);
    vi.spyOn(f.provider, "generateIdentityKeyPair").mockImplementation(async () => {
      const p = await originalIdentity();
      identityKeys.push(p.privateKey);
      return p;
    });
    const originalKyber = f.provider.createKyberPreKeyRecord.bind(f.provider);
    let kyberCalls = 0;
    vi.spyOn(f.provider, "createKyberPreKeyRecord").mockImplementation(async (...args) => {
      kyberCalls++;
      if (kyberCalls === 2) throw failure;
      const k = await originalKyber(...args);
      partial.kyber = k.record;
      return k;
    });

    const gate = deferred();
    const originalKek = f.kekManager.createKek.bind(f.kekManager);
    vi.spyOn(f.kekManager, "createKek").mockImplementationOnce(async (...args) => {
      await gate.promise;
      return originalKek(...args);
    });

    let settled = false;
    const registration = registerUser(f.params).finally(() => {
      settled = true;
    });
    const outcome = registration.catch((e: unknown) => e);
    try {
      await vi.waitFor(() => expect(kyberCalls).toBe(2));
      await vi.waitFor(() => expect(partial.kyber?.every((b) => b === 0)).toBe(true));
      expect(identityKeys[0]!.every((b) => b === 0)).toBe(true);
      expect(settled).toBe(false);
    } finally {
      gate.resolve();
    }
    expect(await outcome).toBe(failure);
    await vi.waitFor(async () => expect(await f.hardwareKeys.ownerOf(DSK_ALIAS)).toBeNull());
    expect(f.server.log).toEqual([]);

    await expect(registerUser(f.params)).resolves.toMatchObject({ deviceId: expect.any(String) });
  });

  it.each(["abort", "lock"] as const)("wipes keys and stops before the server on %s cancellation, then retries", async (mode) => {
    const f = fixture();
    const controller = new AbortController();
    const gate = deferred();
    const originalKek = f.kekManager.createKek.bind(f.kekManager);
    vi.spyOn(f.kekManager, "createKek").mockImplementationOnce(async (...args) => {
      await gate.promise;
      return originalKek(...args);
    });
    const registration = registerUser({ ...f.params, signal: controller.signal });
    const outcome = registration.catch((e: unknown) => e);
    try {
      await vi.waitFor(async () => {
        expect(f.bundles).toHaveLength(1);
        expect(await f.hardwareKeys.ownerOf(DSK_ALIAS)).not.toBeNull();
      });
      if (mode === "abort") controller.abort();
      else appLockStore.lock();
      // Cancellation wipes available keys immediately, without waiting for PIN derivation.
      expectWiped(f.bundles[0]);
    } finally {
      gate.resolve();
    }
    expect(await outcome).toMatchObject({ name: "AbortError" });
    expect(await f.hardwareKeys.ownerOf(DSK_ALIAS)).toBeNull();
    expect(f.server.log).toEqual([]);

    await expect(registerUser(f.params)).resolves.toMatchObject({ deviceId: expect.any(String) });
  });

  it("wipes keys returned after cancellation while generation was in flight", async () => {
    const f = fixture();
    const controller = new AbortController();
    const generated = deferred();
    const gate = deferred();
    const original = f.provider.createKyberPreKeyRecord.bind(f.provider);
    let calls = 0;
    vi.spyOn(f.provider, "createKyberPreKeyRecord").mockImplementation(async (...args) => {
      const k = await original(...args);
      calls++;
      if (calls === 11) {
        generated.resolve();
        await gate.promise;
      }
      return k;
    });
    const outcome = registerUser({ ...f.params, signal: controller.signal }).catch((e: unknown) => e);
    try {
      await generated.promise;
      controller.abort();
    } finally {
      gate.resolve();
    }
    expect(await outcome).toMatchObject({ name: "AbortError" });
    expect(f.server.log).toEqual([]);
    expect(await f.hardwareKeys.ownerOf(DSK_ALIAS)).toBeNull();
  });

  it("preserves an existing account and its hardware signing key", async () => {
    const f = fixture();
    await registerUser(f.params);
    const before = await f.hardwareKeys.signingPublicKey(DSK_ALIAS);
    const generated: Uint8Array[] = [];
    const original = f.provider.generateIdentityKeyPair.bind(f.provider);
    vi.spyOn(f.provider, "generateIdentityKeyPair").mockImplementation(async () => {
      const pair = await original();
      generated.push(pair.privateKey);
      return pair;
    });
    await expect(
      registerUser({ ...f.params, username: "other_" + crypto.randomUUID().slice(0, 8) }),
    ).rejects.toMatchObject({ code: "PHONE_HAS_ACCOUNT" });
    expect(await f.hardwareKeys.signingPublicKey(DSK_ALIAS)).toEqual(before);
    for (const key of generated) expect(key.every((b) => b === 0)).toBe(true);
    const stored = await f.params.cryptoKeyStore.getIdentityPrivateKey();
    expect(stored?.some((b) => b !== 0)).toBe(true);
  });

  it("generates no keys when no PIN was submitted", async () => {
    const f = fixture();
    await expect(registerUser({ ...f.params, appPin: undefined })).rejects.toMatchObject({ code: "PIN_REQUIRED" });
    expect(f.cryptoEngine.generateRegistrationKeyBundle).not.toHaveBeenCalled();
    expect(await f.hardwareKeys.ownerOf(DSK_ALIAS)).toBeNull();
  });

  it("cleans up after a server rejection and succeeds on retry", async () => {
    const f = fixture();
    const failure = Object.assign(new Error("server unavailable"), { status: 503 });
    await expect(
      registerUser({
        ...f.params,
        accountsApi: {
          createAccount: async () => {
            throw failure;
          },
        },
      }),
    ).rejects.toBe(failure);
    expectWiped(f.bundles[0]);
    expect(await f.hardwareKeys.ownerOf(DSK_ALIAS)).toBeNull();
    await expect(registerUser(f.params)).resolves.toMatchObject({ deviceId: expect.any(String) });
  });
  it("connects a successful registration to startup replenishment, skipping fresh keys and honoring a server low signal", async () => {
    const f = fixture();
    await registerUser(f.params);
    const uploadPreKeys = vi.fn(async () => undefined);
    const devicesApi = { uploadPreKeys } as unknown as import("@/lib/api/devices-api").DevicesApi;
    const manager = new PreKeyManager(f.cryptoEngine, f.params.cryptoKeyStore, f.params.identityStore, devicesApi);
    const service = new SignalService(f.cryptoEngine, f.params.identityStore, devicesApi, manager, f.phone.stores.sessionStore);

    await service.replenishLocalPreKeysOnStartup();
    expect(uploadPreKeys).not.toHaveBeenCalled();

    await service.handlePreKeysLow();
    expect(uploadPreKeys).toHaveBeenCalledTimes(1);
  });
});
