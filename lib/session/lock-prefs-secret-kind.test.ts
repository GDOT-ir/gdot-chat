/** PIN vs password preference stored with the lock prefs (non-secret). Isolated SecureStore stub per test. */
import { beforeEach, describe, expect, it } from "vitest";
import * as SecureStore from "expo-secure-store";

import { KekManager } from "@/lib/db/kek-manager";
import {
  defaultLockPrefs,
  detectSecretKind,
  detectSecretKindFromPin,
  loadLockPrefs,
  LOCK_PREFS_SECURE_STORE_OPTIONS,
  parseLockPrefs,
  saveLockPrefs,
  saveSecretKind,
  SECURE_STORE_LOCK_PREFS_KEY,
} from "./lock-prefs";

beforeEach(() => (SecureStore as { __resetSecureStoreStub?: () => void }).__resetSecureStoreStub?.());

describe("secret kind preference", () => {
  it("detectSecretKind: digits only → pin, anything else → passphrase", () => {
    expect(detectSecretKind("12345678")).toBe("pin");
    expect(detectSecretKind("0000")).toBe("pin");
    expect(detectSecretKind("1234abcd")).toBe("passphrase");
    expect(detectSecretKind("pass word!")).toBe("passphrase");
    expect(detectSecretKind("")).toBe("passphrase");
    expect(detectSecretKind("１２３４５６７８")).toBe("passphrase");
    expect(detectSecretKindFromPin(new TextEncoder().encode("12345678"))).toBe("pin");
    expect(detectSecretKindFromPin(new TextEncoder().encode("1234abcd"))).toBe("passphrase");
    expect(detectSecretKindFromPin(new Uint8Array())).toBe("passphrase");
  });

  it("parses only the known secret kinds", () => {
    const d = defaultLockPrefs("android");
    expect(parseLockPrefs(JSON.stringify({ secretKind: "pin" }), d).secretKind).toBe("pin");
    expect(parseLockPrefs(JSON.stringify({ secretKind: "passphrase" }), d).secretKind).toBe("passphrase");
    for (const bad of ["PIN", "password", 1, null, true, {}]) {
      expect(parseLockPrefs(JSON.stringify({ secretKind: bad }), d).secretKind).toBeUndefined();
    }
  });

  it("saveSecretKind keeps the other lock preferences and uses the SEC-34/SEC-44 options", async () => {
    const mine = { timeoutMs: 300_000, idleMs: 120_000, hideInSwitcher: false, screenSecurity: false } as const;
    await saveLockPrefs(mine);
    await saveSecretKind("passphrase");
    expect(await loadLockPrefs(defaultLockPrefs("android"))).toEqual({ ...mine, secretKind: "passphrase" });
    await saveSecretKind("pin");
    expect((await loadLockPrefs(defaultLockPrefs("android"))).secretKind).toBe("pin");
    const stub = SecureStore as unknown as { __getLastOptions: (k: string) => SecureStore.SecureStoreOptions | undefined };
    expect(stub.__getLastOptions(SECURE_STORE_LOCK_PREFS_KEY)).toEqual(LOCK_PREFS_SECURE_STORE_OPTIONS);
  });

  it("saving lock settings afterwards does not forget the secret kind", async () => {
    await saveSecretKind("passphrase");
    await saveLockPrefs({ timeoutMs: 60_000, idleMs: 0, hideInSwitcher: true, screenSecurity: true });
    const loaded = await loadLockPrefs(defaultLockPrefs("android"));
    expect(loaded.timeoutMs).toBe(60_000);
    expect(loaded.secretKind).toBe("passphrase");
  });

  it("wipeKek clears the stored secret kind with the lock prefs", async () => {
    await saveSecretKind("pin");
    expect(await SecureStore.getItemAsync(SECURE_STORE_LOCK_PREFS_KEY)).not.toBeNull();
    await new KekManager().wipeKek();
    expect(await SecureStore.getItemAsync(SECURE_STORE_LOCK_PREFS_KEY)).toBeNull();
    expect((await loadLockPrefs(defaultLockPrefs("android"))).secretKind).toBeUndefined();
  });
});
