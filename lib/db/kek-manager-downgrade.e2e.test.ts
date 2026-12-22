/**
 * Phase 2 round 10 (E2E, KekManager over the SecureStore stub, a hardware-key stub and the real
 * KDF paths): (a) once a hardware-bound envelope has existed on a phone, deleting it and putting an
 * old PIN-only blob back does not reopen the old unlock path; (b) stored KDF settings below the
 * floor are refused. Fresh store, hardware stub, PIN and key per test.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as SecureStore from "expo-secure-store";
import { __resetBiometricStub, __setBiometricStub, SecurityLevel } from "expo-local-authentication";

import {
  PIN_SCRYPT,
  resetPinKdfStateForTests,
  serializePinWrappedKek,
  setPinKdfCalibrationClockForTests,
  wrapKekWithPin,
} from "@/lib/crypto/pin-kek";
import {
  SECURE_STORE_KEK_MODE_KEY,
  SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY,
  SECURE_STORE_PIN_LOCKOUT_KEY,
  SECURE_STORE_PIN_WRAPPED_KEK_KEY,
} from "@/lib/db/constants";
import { KekManager } from "@/lib/db/kek-manager";
import { parseLocalKeyEnvelope } from "@/lib/db/local-key-envelope";
import { bytesToHex } from "@/lib/db/sql-utils";
import { HardwareKeys, LOCAL_ERA_ALIAS, LOCAL_KEY_WRAP_ALIAS } from "@/lib/identity/hardware-keys";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";

const T = 120_000;
const stub = SecureStore as typeof SecureStore & {
  __resetSecureStoreStub(): void;
  __setCanUseBiometricAuthentication(v: boolean): void;
};
const freshPin = () => `pin-${crypto.randomUUID().slice(0, 10)}&`;
const freshKekHex = () => bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
const get = (k: string) => SecureStore.getItemAsync(k);

function newHardware(opts: { hardware?: boolean } = {}) {
  const native = opts.hardware === false ? null : new MemoryNativeKeyBackend("STRONGBOX");
  return { native, keys: new HardwareKeys({ native, software: new SoftwareKeyBackend(new MemorySecretStorage()), minLevel: "SOFTWARE" }) };
}

/** A pre-envelope install: only the PIN-wrapped blob (what rounds 1 and earlier wrote). */
async function legacyBlob(passphrase: string, pin: string): Promise<string> {
  return serializePinWrappedKek(await wrapKekWithPin(passphrase, pin, PIN_SCRYPT));
}

beforeEach(() => {
  stub.__resetSecureStoreStub();
  __resetBiometricStub();
  stub.__setCanUseBiometricAuthentication(false);
  __setBiometricStub({ hasHardware: false, enrolled: false, level: SecurityLevel.NONE });
  setPinKdfCalibrationClockForTests(() => 0);
});
afterEach(() => resetPinKdfStateForTests());

describe("KekManager envelope era: no downgrade to the PIN-only blob (round 10 + P2-20)", () => {
  it("P2-20: a legacy PIN-only blob without an envelope is refused even with no marker; nothing counted; nothing written", async () => {
    const hw = newHardware();
    const pin = freshPin();
    const passphrase = freshKekHex();
    const oldBlob = await legacyBlob(passphrase, pin);
    await SecureStore.setItemAsync(SECURE_STORE_PIN_WRAPPED_KEK_KEY, oldBlob);
    await SecureStore.setItemAsync(SECURE_STORE_KEK_MODE_KEY, "pin");
    expect(hw.native!.aliases).not.toContain(LOCAL_ERA_ALIAS);
    const lockoutBefore = await get(SECURE_STORE_PIN_LOCKOUT_KEY);

    const kek = new KekManager({ hardwareKeys: hw.keys });
    for (const attempt of [pin, freshPin()]) {
      await expect(kek.getPassphraseForDb({ pin: attempt })).rejects.toMatchObject({
        code: "DEVICE_KEY_GONE",
        detail: "LEGACY_PIN_BLOB",
      });
    }
    expect(kek.hasCachedPassphrase()).toBe(false);
    expect(await get(SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY)).toBeNull();
    expect(await get(SECURE_STORE_PIN_WRAPPED_KEK_KEY)).toBe(oldBlob);
    expect(await get(SECURE_STORE_PIN_LOCKOUT_KEY)).toBe(lockoutBefore);
    expect(hw.native!.aliases).not.toContain(LOCAL_ERA_ALIAS);
  }, T);

  it("delete the envelope and restore the old PIN-only blob: refused with ENVELOPE_ERA, even with the right PIN; nothing counted; nothing written", async () => {
    const hw = newHardware();
    const pin = freshPin();
    const setup = new KekManager({ hardwareKeys: hw.keys });
    await setup.createKek(pin);
    const passphrase = await setup.getPassphraseForDb();
    setup.clearCachedPassphrase();
    expect(hw.native!.aliases).toEqual(expect.arrayContaining([LOCAL_KEY_WRAP_ALIAS, LOCAL_ERA_ALIAS]));

    const oldBlob = await legacyBlob(passphrase, pin); // what an attacker kept from before the upgrade
    await SecureStore.deleteItemAsync(SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY);
    await SecureStore.setItemAsync(SECURE_STORE_PIN_WRAPPED_KEK_KEY, oldBlob);
    const lockoutBefore = await get(SECURE_STORE_PIN_LOCKOUT_KEY);

    const kek = new KekManager({ hardwareKeys: hw.keys });
    for (const attempt of [pin, freshPin()]) {
      await expect(kek.getPassphraseForDb({ pin: attempt })).rejects.toMatchObject({ code: "DEVICE_KEY_GONE", detail: "ENVELOPE_ERA" });
    }
    expect(kek.hasCachedPassphrase()).toBe(false);
    expect(await get(SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY)).toBeNull(); // no envelope was invented from the old blob
    expect(await get(SECURE_STORE_PIN_WRAPPED_KEK_KEY)).toBe(oldBlob); // and nothing was changed
    expect(await get(SECURE_STORE_PIN_LOCKOUT_KEY)).toBe(lockoutBefore); // not a wrong PIN, no counter change
  }, T);

  it("a fresh registration (createKek) also leaves the marker; the same downgrade is refused", async () => {
    const hw = newHardware();
    const pin = freshPin();
    const kek = new KekManager({ hardwareKeys: hw.keys });
    await kek.createKek(pin);
    expect(hw.native!.aliases).toContain(LOCAL_ERA_ALIAS);
    const passphrase = await kek.getPassphraseForDb();
    kek.clearCachedPassphrase();

    await SecureStore.deleteItemAsync(SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY);
    await SecureStore.setItemAsync(SECURE_STORE_PIN_WRAPPED_KEK_KEY, await legacyBlob(passphrase, pin));
    await expect(new KekManager({ hardwareKeys: hw.keys }).getPassphraseForDb({ pin })).rejects.toMatchObject({ code: "DEVICE_KEY_GONE", detail: "ENVELOPE_ERA" });
  }, T);

  it("an envelope written before round 10 (no marker) gets it on the next unlock; then the downgrade is refused", async () => {
    const hw = newHardware();
    const pin = freshPin();
    const kek = new KekManager({ hardwareKeys: hw.keys });
    await kek.createKek(pin);
    const passphrase = await kek.getPassphraseForDb();
    kek.clearCachedPassphrase();
    await hw.keys.deleteKey(LOCAL_ERA_ALIAS); // what an older build left behind: envelope, no marker
    expect(hw.native!.aliases).not.toContain(LOCAL_ERA_ALIAS);

    expect(await new KekManager({ hardwareKeys: hw.keys }).getPassphraseForDb({ pin })).toBe(passphrase);
    expect(hw.native!.aliases).toContain(LOCAL_ERA_ALIAS);

    await SecureStore.deleteItemAsync(SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY);
    await SecureStore.setItemAsync(SECURE_STORE_PIN_WRAPPED_KEK_KEY, await legacyBlob(passphrase, pin));
    await expect(new KekManager({ hardwareKeys: hw.keys }).getPassphraseForDb({ pin })).rejects.toMatchObject({ detail: "ENVELOPE_ERA" });
  }, T);

  it("the marker survives lock and app restart, and destructive sign-out (deleteAll) removes it with the other keys", async () => {
    const hw = newHardware();
    const pin = freshPin();
    const kek = new KekManager({ hardwareKeys: hw.keys });
    await kek.createKek(pin);
    kek.clearCachedPassphrase();
    await new KekManager({ hardwareKeys: hw.keys }).getPassphraseForDb({ pin });
    expect(hw.native!.aliases).toContain(LOCAL_ERA_ALIAS);
    await hw.keys.deleteAll();
    expect(hw.native!.aliases).toEqual([]);
  }, T);

  it("a phone without secure hardware keeps the marker in software storage and refuses the downgrade too", async () => {
    const hw = newHardware({ hardware: false });
    const pin = freshPin();
    const kek = new KekManager({ hardwareKeys: hw.keys });
    await kek.createKek(pin);
    const passphrase = await kek.getPassphraseForDb();
    kek.clearCachedPassphrase();
    await SecureStore.deleteItemAsync(SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY);
    await SecureStore.setItemAsync(SECURE_STORE_PIN_WRAPPED_KEK_KEY, await legacyBlob(passphrase, pin));
    await expect(new KekManager({ hardwareKeys: hw.keys }).getPassphraseForDb({ pin })).rejects.toMatchObject({ detail: "ENVELOPE_ERA" });
  }, T);

  it("P2-20: another phone (or software-only phone) with a copied legacy blob and no marker is also refused", async () => {
    const mine = newHardware();
    const pin = freshPin();
    await new KekManager({ hardwareKeys: mine.keys }).createKek(pin);
    const other = newHardware();
    const soft = newHardware({ hardware: false });
    const passphrase = freshKekHex();
    await SecureStore.deleteItemAsync(SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY);
    await SecureStore.setItemAsync(SECURE_STORE_PIN_WRAPPED_KEK_KEY, await legacyBlob(passphrase, pin));
    await expect(new KekManager({ hardwareKeys: other.keys }).getPassphraseForDb({ pin })).rejects.toMatchObject({
      code: "DEVICE_KEY_GONE",
      detail: "LEGACY_PIN_BLOB",
    });
    await expect(new KekManager({ hardwareKeys: soft.keys }).getPassphraseForDb({ pin })).rejects.toMatchObject({
      code: "DEVICE_KEY_GONE",
      detail: "LEGACY_PIN_BLOB",
    });
    expect(await get(SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY)).toBeNull();
  }, T);
});

describe("KekManager minimum KDF settings from storage (round 10)", () => {
  async function sealedPhone() {
    const hw = newHardware();
    const pin = freshPin();
    const kek = new KekManager({ hardwareKeys: hw.keys });
    await kek.createKek(pin);
    const passphrase = await kek.getPassphraseForDb();
    kek.clearCachedPassphrase();
    return { hw, pin, passphrase };
  }

  it.each([
    ["Argon2 memory 16 MiB", { alg: "argon2id", m: 16 * 1024, t: 3, p: 1, dkLen: 32 }],
    ["Argon2 time cost 1", { alg: "argon2id", m: 64 * 1024, t: 1, p: 1, dkLen: 32 }],
    ["scrypt N=2^10", { N: 2 ** 10, r: 8, p: 1, dkLen: 32 }],
  ])("an envelope edited to %s is refused before any KDF runs; not a wrong PIN; the right device and PIN still work after restoring it", async (_n, kdf) => {
    const { hw, pin, passphrase } = await sealedPhone();
    const good = (await get(SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY))!;
    await SecureStore.setItemAsync(SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY, JSON.stringify({ ...JSON.parse(good), kdf }));
    const lockoutBefore = await get(SECURE_STORE_PIN_LOCKOUT_KEY);

    const kek = new KekManager({ hardwareKeys: hw.keys });
    await expect(kek.getPassphraseForDb({ pin })).rejects.toMatchObject({ code: "UNKNOWN" });
    expect(await get(SECURE_STORE_PIN_LOCKOUT_KEY)).toBe(lockoutBefore);
    expect(kek.hasCachedPassphrase()).toBe(false);

    await SecureStore.setItemAsync(SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY, good);
    expect(parseLocalKeyEnvelope(good).kdf).toMatchObject({ alg: "argon2id" });
    expect(await new KekManager({ hardwareKeys: hw.keys }).getPassphraseForDb({ pin })).toBe(passphrase);
  }, T);

  it("an old PIN-only blob edited down to scrypt N=2^10 is refused (no envelope is created from it)", async () => {
    const hw = newHardware();
    const pin = freshPin();
    const passphrase = freshKekHex();
    const blob = JSON.parse(await legacyBlob(passphrase, pin));
    await SecureStore.setItemAsync(SECURE_STORE_PIN_WRAPPED_KEK_KEY, JSON.stringify({ ...blob, kdf: { ...blob.kdf, N: 2 ** 10 } }));
    await SecureStore.setItemAsync(SECURE_STORE_KEK_MODE_KEY, "pin");
    await expect(new KekManager({ hardwareKeys: hw.keys }).getPassphraseForDb({ pin })).rejects.toBeTruthy();
    expect(await get(SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY)).toBeNull();
  }, T);
});
