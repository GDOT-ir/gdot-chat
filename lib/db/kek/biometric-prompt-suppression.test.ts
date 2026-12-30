import { randomBytes, randomUUID } from "node:crypto";

import * as LocalAuthentication from "expo-local-authentication";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NativeKeyVaultBridge } from "gdot-hardware-keys";

import * as capability from "@/lib/auth/biometric-capability";
import {
  SECURE_STORE_KEK_BIO_FORMAT_KEY,
  SECURE_STORE_KEK_KEY,
  SECURE_STORE_KEK_MODE_KEY,
} from "@/lib/db/constants";
import { KekBiometricStore } from "@/lib/db/kek/biometric-store";
import * as secure from "@/lib/db/kek/secure-storage";
import {
  BIO_FORMAT_BYTES,
  BIO_FORMAT_LEGACY,
  BIO_PREFIX,
  STORED_PIN_BIOMETRIC,
  type BiometricByteStore,
} from "@/lib/db/kek/types";
import * as envelopeStore from "@/lib/db/kek/envelope-store";
import {
  tryUnwrapWithBiometricViaVault,
  unwrapWithBiometricBytes,
  type KekUnlockContext,
} from "@/lib/db/kek/unlock-flows";
import * as localEnvelope from "@/lib/db/local-key-envelope";
import { appLockStore, withBiometricPromptSuppression } from "@/lib/session/app-lock-store";

const storage = new Map<string, string>();
let prompt: (kind: string) => Promise<void>;
let prompts: { kind: string; suppressed: boolean }[];

beforeEach(() => {
  storage.clear();
  storage.set(SECURE_STORE_KEK_MODE_KEY, STORED_PIN_BIOMETRIC);
  prompts = [];
  prompt = async () => undefined;
  vi.spyOn(secure, "secureGet").mockImplementation(async (key, options) => {
    if (options?.requireAuthentication) await runPrompt("legacy-read");
    return storage.get(key) ?? null;
  });
  vi.spyOn(secure, "secureSet").mockImplementation(async (key, value, options) => {
    if (options?.requireAuthentication) await runPrompt("legacy-write");
    storage.set(key, value);
  });
  vi.spyOn(secure, "secureDelete").mockImplementation(async (key) => {
    storage.delete(key);
  });
  vi.spyOn(capability, "assertStrongBiometricForSecureStore").mockResolvedValue(undefined);
  vi.spyOn(envelopeStore, "readEnvelopeRaw").mockImplementation(async () => JSON.stringify({ fixture: randomUUID() }));
  vi.spyOn(envelopeStore, "readEnvelope").mockImplementation(async () => ({}) as localEnvelope.LocalKeyEnvelope);
  vi.spyOn(localEnvelope, "parseLocalKeyEnvelope").mockImplementation((raw) => JSON.parse(raw));
  vi.spyOn(localEnvelope, "localKeyBackend").mockReturnValue("native");
  vi.spyOn(localEnvelope, "openLocalKeyWithPinKey").mockImplementation(async () => new Uint8Array(randomBytes(32)));
});

afterEach(async () => {
  vi.restoreAllMocks();
  (await import("@/lib/test/expo-local-authentication-stub")).__resetBiometricStub();
  (await import("@/lib/test/expo-secure-store-stub")).__setCanUseBiometricAuthentication(false);
});

async function runPrompt(kind: string) {
  prompts.push({ kind, suppressed: appLockStore.isSuppressingBackgroundLock() });
  await Promise.resolve();
  await prompt(kind);
}

function fixture(legacy = false) {
  const secret = new Uint8Array(randomBytes(32));
  const handle = randomUUID();
  const vault = {
    saveVaultBiometricSecret: async () => runPrompt("vault-write"),
    unlockWithBiometric: async () => {
      await runPrompt("vault-read");
      return { status: "ok", vaultHandle: handle };
    },
    unlockWithLegacyPinKey: async () => ({ status: "unsupported_backend" }),
  } as unknown as NativeKeyVaultBridge;
  const bytes: BiometricByteStore = {
    saveBiometricSecret: async () => runPrompt("bytes-write"),
    readBiometricSecret: async () => {
      await runPrompt("bytes-read");
      return Uint8Array.from(secret);
    },
    hasBiometricSecret: async () => true,
    deleteBiometricSecret: async () => undefined,
  };
  storage.set(SECURE_STORE_KEK_BIO_FORMAT_KEY, legacy ? BIO_FORMAT_LEGACY : BIO_FORMAT_BYTES);
  storage.set(SECURE_STORE_KEK_KEY, BIO_PREFIX + Buffer.from(secret).toString("hex"));
  const byteStore = new KekBiometricStore(legacy ? null : bytes, legacy ? null : vault);
  const ctx: KekUnlockContext = {
    clock: () => ({ mono: Date.now(), bootId: randomUUID() }),
    keys: {} as KekUnlockContext["keys"],
    bioByteStore: legacy ? null : bytes,
    nativeVault: vault,
    bioStore: byteStore,
    setVaultHandle: (h) => h,
    setCacheBytes: (k) => k,
    silentWipe: async () => undefined,
  };
  return { secret, handle, vault, bytes, byteStore, ctx };
}

type Case = {
  name: string;
  legacy?: boolean;
  expected: string[];
  run: (f: ReturnType<typeof fixture>) => Promise<unknown>;
  resolvesOnCancel?: boolean;
};

const cases: Case[] = [
  {
    name: "save native vault biometric copy",
    expected: ["vault-write"],
    run: (f) => f.byteStore.writeVaultBiometricCopy(f.handle),
  },
  {
    name: "renew native vault biometric copy after changing PIN",
    expected: ["vault-write"],
    run: async (f) => {
      const renewed = await f.byteStore.renewVaultBiometricCopy(f.handle);
      if (!renewed) throw new Error("not renewed");
    },
  },
  {
    name: "save native byte biometric copy",
    expected: ["bytes-write"],
    run: (f) => f.byteStore.writeBiometricCopy(f.secret),
  },
  {
    name: "renew native byte biometric copy",
    expected: ["bytes-write"],
    run: async (f) => {
      const renewed = await f.byteStore.renewBiometricCopy(f.secret);
      if (!renewed) throw new Error("not renewed");
    },
  },
  {
    name: "save legacy SecureStore biometric copy",
    legacy: true,
    expected: ["legacy-write"],
    run: (f) => f.byteStore.writeBiometricCopy(f.secret),
  },
  {
    name: "unlock native vault",
    expected: ["vault-read"],
    run: (f) => tryUnwrapWithBiometricViaVault(f.ctx),
  },
  {
    name: "unlock native vault with legacy copy",
    legacy: true,
    expected: ["legacy-read"],
    run: (f) => tryUnwrapWithBiometricViaVault({ ...f.ctx, nativeVault: f.vault }),
  },
  {
    name: "unlock native bytes",
    expected: ["bytes-read"],
    run: (f) => unwrapWithBiometricBytes(f.ctx),
  },
  {
    name: "unlock legacy SecureStore copy",
    legacy: true,
    expected: ["legacy-read"],
    run: (f) => unwrapWithBiometricBytes(f.ctx),
  },
  {
    name: "migrate legacy copy to native bytes",
    legacy: true,
    expected: ["legacy-read", "bytes-write"],
    run: (f) => {
      const bytes = { ...f.bytes, hasBiometricSecret: async () => false };
      return unwrapWithBiometricBytes({
        ...f.ctx,
        bioByteStore: bytes,
        bioStore: new KekBiometricStore(bytes, null),
      });
    },
  },
  {
    name: "LocalAuthentication device prompt",
    expected: ["local-auth"],
    run: () => localAuth(async () => undefined),
  },
];

async function localAuth(before: () => Promise<void>) {
  const local = await import("@/lib/test/expo-local-authentication-stub");
  const store = await import("@/lib/test/expo-secure-store-stub");
  local.__setBiometricStub({ enrolled: true });
  store.__setCanUseBiometricAuthentication(true);
  vi.spyOn(LocalAuthentication, "authenticateAsync").mockImplementation(async () => {
    await before();
    await runPrompt("local-auth");
    return { success: true };
  });
  return capability.authenticateWithDeviceFallback("Confirm " + randomUUID());
}

describe("shared biometric prompt background-lock suppression", () => {
  it.each(cases)("pauses background lock during $name and restores it on success", async (c) => {
    expect(appLockStore.isSuppressingBackgroundLock()).toBe(false);
    const begin = vi.spyOn(appLockStore, "beginSuppressBackgroundLock");
    const end = vi.spyOn(appLockStore, "endSuppressBackgroundLock");
    await c.run(fixture(c.legacy));
    expect(prompts).toEqual(c.expected.map((kind) => ({ kind, suppressed: true })));
    expect(begin).toHaveBeenCalledTimes(c.expected.length);
    expect(end).toHaveBeenCalledTimes(c.expected.length);
    expect(appLockStore.isSuppressingBackgroundLock()).toBe(false);
  });

  it.each(cases)("restores background lock when $name is cancelled", async (c) => {
    const begin = vi.spyOn(appLockStore, "beginSuppressBackgroundLock");
    const end = vi.spyOn(appLockStore, "endSuppressBackgroundLock");
    const last = c.expected[c.expected.length - 1];
    prompt = async (kind) => {
      if (kind === last) throw new Error("cancelled " + randomUUID());
    };
    await c.run(fixture(c.legacy)).catch(() => undefined);
    expect(prompts).toEqual(c.expected.map((kind) => ({ kind, suppressed: true })));
    expect(begin).toHaveBeenCalledTimes(c.expected.length);
    expect(end).toHaveBeenCalledTimes(c.expected.length);
    expect(appLockStore.isSuppressingBackgroundLock()).toBe(false);
  });

  it.each([false, true])("keeps an outer screen's suppression until that screen ends (error=%s)", async (fails) => {
    const f = fixture();
    const lock = vi.spyOn(appLockStore, "lock");
    appLockStore.beginSuppressBackgroundLock(); // existing screen-level wrapper
    try {
      prompt = async () => {
        expect(appLockStore.isSuppressingBackgroundLock()).toBe(true);
        if (fails) throw new Error("prompt failed");
      };
      await f.byteStore.writeVaultBiometricCopy(f.handle).catch(() => undefined);
      expect(appLockStore.isSuppressingBackgroundLock()).toBe(true);
      appLockStore.onBackground();
      expect(lock).not.toHaveBeenCalled();
    } finally {
      appLockStore.endSuppressBackgroundLock();
    }
    expect(appLockStore.isSuppressingBackgroundLock()).toBe(false);
    appLockStore.onBackground();
    expect(lock).toHaveBeenCalledTimes(1);
  });

  it("balances overlapping prompts that finish in a different order", async () => {
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const first = withBiometricPromptSuppression(() => new Promise<void>((r) => { releaseFirst = r; }));
    const second = withBiometricPromptSuppression(() => new Promise<void>((r) => { releaseSecond = r; }));
    await Promise.resolve();
    expect(appLockStore.isSuppressingBackgroundLock()).toBe(true);
    releaseFirst();
    await first;
    expect(appLockStore.isSuppressingBackgroundLock()).toBe(true);
    releaseSecond();
    await second;
    expect(appLockStore.isSuppressingBackgroundLock()).toBe(false);
  });

  it("releases suppression after a synchronous prompt error", async () => {
    await expect(
      withBiometricPromptSuppression(() => {
        throw new Error("synchronous failure");
      }),
    ).rejects.toThrow("synchronous failure");
    expect(appLockStore.isSuppressingBackgroundLock()).toBe(false);
  });

  it("releases suppression when LocalAuthentication returns an unsuccessful result", async () => {
    await localAuth(async () => undefined);
    vi.mocked(LocalAuthentication.authenticateAsync).mockImplementation(async () => {
      await runPrompt("local-auth");
      return { success: false, error: "user_cancel" };
    });
    await expect(capability.authenticateWithDeviceFallback("Confirm")).rejects.toMatchObject({ code: "USER_CANCEL" });
    expect(prompts.every((p) => p.suppressed)).toBe(true);
    expect(appLockStore.isSuppressingBackgroundLock()).toBe(false);
  });

  it("does not start suppression if the capability check fails before a prompt", async () => {
    vi.mocked(capability.assertStrongBiometricForSecureStore).mockRejectedValueOnce(new Error("unavailable"));
    const begin = vi.spyOn(appLockStore, "beginSuppressBackgroundLock");
    const f = fixture();
    await expect(f.byteStore.writeVaultBiometricCopy(f.handle)).rejects.toThrow("unavailable");
    expect(begin).not.toHaveBeenCalled();
    expect(prompts).toEqual([]);
  });
});
