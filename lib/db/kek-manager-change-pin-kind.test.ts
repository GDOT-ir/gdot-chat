/** changePin keeps the lock screen's PIN-vs-password preference in sync. Fresh secrets per test. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as SecureStore from "expo-secure-store";

import { KekManager } from "@/lib/db/kek-manager";
import { defaultLockPrefs, loadLockPrefs, saveSecretKind } from "@/lib/session/lock-prefs";
import { useFastPinKdf, useRealPinKdf } from "@/lib/test/fast-pin-kdf";

const kind = async () => (await loadLockPrefs(defaultLockPrefs("android"))).secretKind;

beforeEach(() => {
  (SecureStore as { __resetSecureStoreStub?: () => void }).__resetSecureStoreStub?.();
  useFastPinKdf();
});
afterEach(() => useRealPinKdf());

describe("KekManager.changePin updates secretKind", () => {
  it("passphrase → pin", async () => {
    const kek = new KekManager();
    await kek.createKek("old-password-x");
    await saveSecretKind("passphrase");
    await kek.changePin("old-password-x", "24681357");
    expect(await kind()).toBe("pin");
  }, 60_000);

  it("pin → passphrase, including when the new PIN is passed as bytes", async () => {
    const kek = new KekManager();
    await kek.createKek("13572468");
    await saveSecretKind("pin");
    await kek.changePin("13572468", new TextEncoder().encode("brand-new-pass"));
    expect(await kind()).toBe("passphrase");
  }, 60_000);

  it("wrong current PIN leaves the secret kind unchanged", async () => {
    const kek = new KekManager();
    await kek.createKek("13572468");
    await saveSecretKind("pin");
    await expect(kek.changePin("wrong-pin-000", "brand-new-pass")).rejects.toBeTruthy();
    expect(await kind()).toBe("pin");
  }, 60_000);
});
