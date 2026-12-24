import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as SecureStore from "expo-secure-store";
import {
  __resetBiometricStub,
  __setBiometricStub,
  SecurityLevel,
} from "expo-local-authentication";
import { gcm } from "@noble/ciphers/aes.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hexToBytes, randomBytes } from "@noble/hashes/utils.js";
import type { NativeKeyVaultBridge, NativeVaultResult } from "gdot-hardware-keys";

import { AppAuthError } from "@/lib/auth/app-auth-error";
import { base64ToBytes, bytesToBase64, bytesToText, textToBytes } from "@/lib/crypto/encoding";
import {
  SECURE_STORE_DURESS_KEY,
  SECURE_STORE_KEK_BIO_FORMAT_KEY,
  SECURE_STORE_KEK_KEY,
  SECURE_STORE_KEK_MODE_KEY,
  SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY,
  SECURE_STORE_PIN_WRAPPED_KEK_KEY,
} from "@/lib/db/constants";
import { parseDuressRecord, serializeDuressRecord } from "@/lib/db/duress-verifier";
import { BIO_SECRET_ALIAS, KekManager, type BiometricByteStore } from "@/lib/db/kek-manager";
import {
  localKeyBackend,
  localKeyUsesArgon2,
  parseLocalKeyEnvelope,
  serializeLocalKeyEnvelope,
  type LocalKeyEnvelope,
} from "@/lib/db/local-key-envelope";
import { bytesToHex } from "@/lib/db/sql-utils";
import { useFastPinKdf, useRealPinKdf } from "@/lib/test/fast-pin-kdf";

const AUTH_INFO = textToBytes("gdot/auth-tokens/v1");

function makeFakeNativeVault() {
  const vault = new Map<string, Uint8Array>();
  const bioStore = new Map<string, Uint8Array>();
  const secretKByEnv = new Map<string, Uint8Array>();
  const pinByKey = new Map<string, string>();
  const duressByTag = new Map<string, string>();
  let nextHandle = 1;
  let forceBackend: "native" | "software" = "native";
  let forceDeviceKeyGone = false;
  let forceNeedsKdfUpgrade = false;
  let forceUnsupportedOnUnlock = false;

  const calls = {
    sealNewEnvelope: 0,
    unlockWithPin: 0,
    unlockWithLegacyPinKey: 0,
    rewrapEnvelope: 0,
    sealDuressRecord: 0,
    saveVaultBiometricSecret: 0,
    unlockWithBiometric: 0,
    sealAuthTokens: 0,
    unsealAuthTokens: 0,
    released: [] as string[],
    clearedAll: 0,
  };

  function makeEnvelope(backend: "native" | "software", kind: "argon2id" | "scrypt" = "argon2id"): LocalKeyEnvelope {
    const marker = new Uint8Array([0x47, 0x48, 0x57, 0x01, backend === "native" ? 0x01 : 0x02, ...randomBytes(40)]);
    const pinSaltB64 = bytesToBase64(randomBytes(16));
    const kekSaltB64 = bytesToBase64(randomBytes(16));
    const ciphertextB64 = bytesToBase64(randomBytes(48));
    const nonceB64 = bytesToBase64(randomBytes(12));
    if (kind === "argon2id") {
      return {
        v: 4,
        kdf: { alg: "argon2id", m: 65536, t: 3, p: 1, dkLen: 32 },
        pinSaltB64,
        kekSaltB64,
        hB64: bytesToBase64(marker),
        nonceB64,
        ciphertextB64,
      };
    }
    return {
      v: 4,
      kdf: { N: 32768, r: 8, p: 1, dkLen: 32 },
      pinSaltB64,
      kekSaltB64,
      hB64: bytesToBase64(marker),
      nonceB64,
      ciphertextB64,
    };
  }

  function sealAuthWithKey(k: Uint8Array, plaintextJson: string): string {
    const salt = randomBytes(16);
    const nonce = randomBytes(12);
    const kHexBytes = textToBytes(bytesToHex(k));
    const key = hkdf(sha256, kHexBytes, salt, AUTH_INFO, 32);
    const ct = gcm(key, nonce, AUTH_INFO).encrypt(textToBytes(plaintextJson));
    return JSON.stringify({ v: 1, saltB64: bytesToBase64(salt), nonceB64: bytesToBase64(nonce), ciphertextB64: bytesToBase64(ct) });
  }

  function unsealAuthWithKey(k: Uint8Array, sealedJson: string): string | null {
    try {
      const obj = JSON.parse(sealedJson) as { v: number; saltB64: string; nonceB64: string; ciphertextB64: string };
      if (obj.v !== 1) return null;
      const kHexBytes = textToBytes(bytesToHex(k));
      const key = hkdf(sha256, kHexBytes, base64ToBytes(obj.saltB64), AUTH_INFO, 32);
      const pt = gcm(key, base64ToBytes(obj.nonceB64), AUTH_INFO).decrypt(base64ToBytes(obj.ciphertextB64));
      return bytesToText(pt);
    } catch {
      return null;
    }
  }

  const bridge: NativeKeyVaultBridge = {
    async sealNewEnvelope(pinBytes): Promise<NativeVaultResult> {
      calls.sealNewEnvelope++;
      if (forceDeviceKeyGone) return { status: "device_key_gone", detail: "WRAP_KEY_MISSING" };
      if (forceBackend === "software") return { status: "unsupported_backend" };
      const env = makeEnvelope("native", "argon2id");
      const envJson = serializeLocalKeyEnvelope(env);
      const k = randomBytes(32);
      const handle = "nv-" + nextHandle++;
      vault.set(handle, Uint8Array.from(k));
      secretKByEnv.set(env.ciphertextB64, Uint8Array.from(k));
      pinByKey.set(env.ciphertextB64, bytesToText(pinBytes));
      return {
        status: "ok",
        vaultHandle: handle,
        envelopeJson: envJson,
        usesArgon2: true,
        needsKdfUpgrade: false,
        backend: "native",
      };
    },

    async unlockWithPin(pinBytes, envelopeJson, duressJson): Promise<NativeVaultResult> {
      calls.unlockWithPin++;
      if (forceUnsupportedOnUnlock) return { status: "unsupported_backend" };
      const env = parseLocalKeyEnvelope(envelopeJson);
      if (localKeyBackend(env) !== "native") return { status: "unsupported_backend" };
      if (forceDeviceKeyGone) return { status: "device_key_gone", detail: "WRAP_KEY_INVALIDATED" };
      const pinStr = bytesToText(pinBytes);
      const duress = parseDuressRecord(duressJson);
      if (duress && duressByTag.get(duress.tagB64) === pinStr) {
        return { status: "duress" };
      }
      const expected = pinByKey.get(env.ciphertextB64);
      const k = secretKByEnv.get(env.ciphertextB64);
      if (!expected || !k || pinStr !== expected) {
        return { status: "wrong_pin" };
      }
      const handle = "nv-" + nextHandle++;
      vault.set(handle, Uint8Array.from(k));
      const usesArgon2 = localKeyUsesArgon2(env);
      return {
        status: "ok",
        vaultHandle: handle,
        usesArgon2,
        needsKdfUpgrade: forceNeedsKdfUpgrade || !usesArgon2,
        backend: "native",
      };
    },

    async unlockWithLegacyPinKey(pinKeyBytes, envelopeJson): Promise<NativeVaultResult> {
      calls.unlockWithLegacyPinKey++;
      const env = parseLocalKeyEnvelope(envelopeJson);
      if (localKeyBackend(env) !== "native") return { status: "unsupported_backend" };
      if (forceDeviceKeyGone) return { status: "device_key_gone", detail: "WRAP_KEY_INVALIDATED" };
      const k = secretKByEnv.get(env.ciphertextB64);
      const expectedHex = bytesToHex(sha256(textToBytes(pinByKey.get(env.ciphertextB64) ?? "")));
      if (!k || bytesToHex(pinKeyBytes) !== expectedHex) return { status: "wrong_pin" };
      const handle = "nv-" + nextHandle++;
      vault.set(handle, Uint8Array.from(k));
      return { status: "ok", vaultHandle: handle, backend: "native" };
    },

    async rewrapEnvelope(vaultHandle, newPinBytes, envelopeJson, _keepPinKdf, duressJson): Promise<NativeVaultResult> {
      calls.rewrapEnvelope++;
      const k = vault.get(vaultHandle);
      if (!k) return { status: "vault_missing" };
      const oldEnv = parseLocalKeyEnvelope(envelopeJson);
      if (forceDeviceKeyGone) return { status: "device_key_gone", detail: "WRAP_KEY_MISSING" };
      const newPinStr = bytesToText(newPinBytes);
      const duress = parseDuressRecord(duressJson);
      const duressMatched = Boolean(duress && duressByTag.get(duress.tagB64) === newPinStr);
      const newEnv = makeEnvelope("native", "argon2id");
      const newEnvJson = serializeLocalKeyEnvelope(newEnv);
      secretKByEnv.set(newEnv.ciphertextB64, Uint8Array.from(k));
      pinByKey.set(newEnv.ciphertextB64, newPinStr);
      if (oldEnv.ciphertextB64 !== newEnv.ciphertextB64) {
        secretKByEnv.delete(oldEnv.ciphertextB64);
        pinByKey.delete(oldEnv.ciphertextB64);
      }
      forceNeedsKdfUpgrade = false;
      return {
        status: "ok",
        vaultHandle,
        envelopeJson: newEnvJson,
        usesArgon2: true,
        needsKdfUpgrade: false,
        backend: "native",
        duressMatched,
      };
    },

    async sealDuressRecord(vaultHandle, duressPinBytes, envelopeJson): Promise<NativeVaultResult> {
      calls.sealDuressRecord++;
      if (!vault.has(vaultHandle)) return { status: "vault_missing" };
      const env = parseLocalKeyEnvelope(envelopeJson);
      const duressPin = bytesToText(duressPinBytes);
      if (duressPin === pinByKey.get(env.ciphertextB64)) return { status: "duress_pin_invalid" };
      const saltB64 = bytesToBase64(randomBytes(16));
      const tagB64 = bytesToBase64(sha256(textToBytes("duress:" + env.pinSaltB64 + ":" + duressPin)));
      duressByTag.set(tagB64, duressPin);
      return {
        status: "ok",
        vaultHandle,
        envelopeJson: serializeDuressRecord({ v: 1, saltB64, tagB64 }),
      };
    },

    async saveVaultBiometricSecret(vaultHandle, alias, _promptTitle): Promise<void> {
      calls.saveVaultBiometricSecret++;
      const k = vault.get(vaultHandle);
      if (!k) throw new Error("vault_missing");
      bioStore.set(alias, Uint8Array.from(k));
    },

    async unlockWithBiometric(alias, _promptTitle, envelopeJson): Promise<NativeVaultResult> {
      calls.unlockWithBiometric++;
      const env = parseLocalKeyEnvelope(envelopeJson);
      if (localKeyBackend(env) !== "native") return { status: "unsupported_backend" };
      if (forceDeviceKeyGone) return { status: "device_key_gone", detail: "WRAP_KEY_INVALIDATED" };
      const k = bioStore.get(alias);
      if (!k) return { status: "biometric_missing" };
      const handle = "nv-" + nextHandle++;
      vault.set(handle, Uint8Array.from(k));
      return { status: "ok", vaultHandle: handle, backend: "native" };
    },

    async sealAuthTokens(vaultHandle, plaintextJson): Promise<string> {
      calls.sealAuthTokens++;
      const k = vault.get(vaultHandle);
      if (!k) throw new Error("vault_missing");
      return sealAuthWithKey(k, plaintextJson);
    },

    async unsealAuthTokens(vaultHandle, sealedJson): Promise<string | null> {
      calls.unsealAuthTokens++;
      const k = vault.get(vaultHandle);
      if (!k) return null;
      return unsealAuthWithKey(k, sealedJson);
    },

    releaseVault(vaultHandle: string): void {
      calls.released.push(vaultHandle);
      const buf = vault.get(vaultHandle);
      if (buf) {
        buf.fill(0);
        vault.delete(vaultHandle);
      }
    },

    clearAllVaults(): void {
      calls.clearedAll++;
      for (const buf of vault.values()) buf.fill(0);
      vault.clear();
    },
  };

  const bioByteStore: BiometricByteStore = {
    async saveBiometricSecret(alias, secret) {
      bioStore.set(alias, Uint8Array.from(secret));
    },
    async readBiometricSecret(alias) {
      const v = bioStore.get(alias);
      return v ? Uint8Array.from(v) : null;
    },
    async hasBiometricSecret(alias) {
      return bioStore.has(alias);
    },
    async deleteBiometricSecret(alias) {
      bioStore.delete(alias);
    },
  };

  return {
    bridge,
    bioByteStore,
    vault,
    calls,
    setForceBackend(b: "native" | "software") {
      forceBackend = b;
    },
    setForceDeviceKeyGone(v: boolean) {
      forceDeviceKeyGone = v;
    },
    setForceNeedsKdfUpgrade(v: boolean) {
      forceNeedsKdfUpgrade = v;
    },
    setForceUnsupportedOnUnlock(v: boolean) {
      forceUnsupportedOnUnlock = v;
    },
    registerLegacyPinKey(pin: string) {
      return hexToBytes(bytesToHex(sha256(textToBytes(pin))));
    },
  };
}

function setupStrongBio() {
  (SecureStore as { __setCanUseBiometricAuthentication?: (v: boolean) => void }).__setCanUseBiometricAuthentication?.(true);
  __setBiometricStub({
    hasHardware: true,
    enrolled: true,
    level: SecurityLevel.BIOMETRIC_STRONG,
  });
}

const freshPin = () => "p-" + crypto.randomUUID().slice(0, 10) + "!";

describe("KekManager D-03 native DB-key vault path", () => {
  beforeEach(() => {
    (SecureStore as { __resetSecureStoreStub?: () => void }).__resetSecureStoreStub?.();
    __resetBiometricStub();
    setupStrongBio();
    useFastPinKdf();
  });

  afterEach(() => {
    useRealPinKdf();
  });

  it("creates, unlocks via opaque vault handle, refuses to export raw K, and releases on lock/wipe", async () => {
    const fake = makeFakeNativeVault();
    const mgr = new KekManager({
      nativeVault: fake.bridge,
      biometricByteStore: fake.bioByteStore,
    });
    const pin = freshPin();

    const created = await mgr.createKek(pin, { biometric: true });
    expect(created.biometricEnabled).toBe(true);
    expect(fake.calls.sealNewEnvelope).toBe(1);
    expect(fake.calls.saveVaultBiometricSecret).toBe(1);
    expect(mgr.hasCachedPassphrase()).toBe(true);

    // Must return opaque vault handle, NEVER raw key bytes or hex string.
    const cred = await mgr.getDbUnlockCredential();
    expect(cred.kind).toBe("vault");
    if (cred.kind !== "vault") throw new Error("expected vault");
    expect(cred.handle.startsWith("nv-")).toBe(true);
    await expect(mgr.getKeyBytesForDb()).rejects.toThrow(/Native vault is active/);
    await expect(mgr.getPassphraseForDb()).rejects.toThrow(/Native vault is active/);

    // Lock synchronously releases the native vault handle and clears native memory.
    mgr.clearCachedPassphrase();
    expect(mgr.hasCachedPassphrase()).toBe(false);
    expect(fake.calls.released).toContain(cred.handle);
    expect(fake.vault.size).toBe(0);

    // Unlock via PIN returns a fresh handle and keeps cachedKeyBytes null.
    const cred2 = await mgr.getDbUnlockCredential({ pin });
    expect(cred2.kind).toBe("vault");
    if (cred2.kind !== "vault") throw new Error("expected vault");
    expect(cred2.handle).not.toBe(cred.handle);
    expect(fake.calls.unlockWithPin).toBe(1);

    // Wipe calls clearAllVaults and zeros native buffers.
    await mgr.wipeKek();
    expect(fake.calls.clearedAll).toBe(1);
    expect(fake.vault.size).toBe(0);
    expect(mgr.hasCachedPassphrase()).toBe(false);
  });

  it("handles duress PIN (silent wipe), wrong PIN, device_key_gone, and P2-20 legacy blob refusal", async () => {
    const fake = makeFakeNativeVault();
    const wipeHandler = vi.fn(async () => undefined);
    const mgr = new KekManager({
      nativeVault: fake.bridge,
      biometricByteStore: fake.bioByteStore,
    });
    mgr.setAttemptLimitHandler(wipeHandler);
    const realPin = freshPin();
    const duressPin = freshPin();

    await mgr.createKek(realPin);
    await mgr.setDuressPin(realPin, duressPin);
    expect(fake.calls.sealDuressRecord).toBe(1);
    expect(await SecureStore.getItemAsync(SECURE_STORE_DURESS_KEY)).toBeTruthy();

    // Wrong PIN throws AUTH_FAILED.
    mgr.clearCachedPassphrase();
    await expect(mgr.getDbUnlockCredential({ pin: freshPin() })).rejects.toMatchObject({
      code: "AUTH_FAILED",
    });

    // device_key_gone propagates cleanly without counting as a wipe.
    fake.setForceDeviceKeyGone(true);
    await expect(mgr.getDbUnlockCredential({ pin: realPin })).rejects.toMatchObject({
      code: "DEVICE_KEY_GONE",
    });
    fake.setForceDeviceKeyGone(false);

    // Duress PIN triggers SILENT_WIPE and clears native vaults.
    await expect(mgr.getDbUnlockCredential({ pin: duressPin })).rejects.toMatchObject({
      code: "SILENT_WIPE",
    });
    expect(wipeHandler).toHaveBeenCalledWith("duress");
    expect(fake.calls.clearedAll).toBe(1);

    // P2-20: legacy PIN-only blob without envelope is refused unconditionally with DEVICE_KEY_GONE.
    await SecureStore.setItemAsync(SECURE_STORE_PIN_WRAPPED_KEK_KEY, "legacy-blob");
    await expect(mgr.getDbUnlockCredential({ pin: realPin })).rejects.toBeInstanceOf(AppAuthError);
    await expect(mgr.getDbUnlockCredential({ pin: realPin })).rejects.toMatchObject({
      code: "DEVICE_KEY_GONE",
    });
  });

  it("supports biometric unlock, legacy p1: migration, changePin rewrap (dropping colliding duress), and KDF upgrade", async () => {
    const fake = makeFakeNativeVault();
    const mgr = new KekManager({
      nativeVault: fake.bridge,
      biometricByteStore: fake.bioByteStore,
    });
    const pin1 = freshPin();
    const pin2 = freshPin();

    await mgr.createKek(pin1, { biometric: true });
    await mgr.setDuressPin(pin1, pin2);
    mgr.clearCachedPassphrase();

    // Native biometric unlock (p2 raw bytes).
    const bioCred = await mgr.getDbUnlockCredential();
    expect(bioCred.kind).toBe("vault");
    expect(fake.calls.unlockWithBiometric).toBe(1);

    // Changing real PIN to match duress PIN rewraps in vault and clears the colliding duress record.
    const oldEnv = await SecureStore.getItemAsync(SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY);
    const chg = await mgr.changePin(pin1, pin2);
    expect(chg.biometricEnabled).toBe(true);
    expect(fake.calls.rewrapEnvelope).toBe(1);
    const newEnv = await SecureStore.getItemAsync(SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY);
    expect(newEnv).not.toBe(oldEnv);

    // Unlocking with pin2 succeeds (no longer duress).
    mgr.clearCachedPassphrase();
    const credAfterChange = await mgr.getDbUnlockCredential({ pin: pin2 });
    expect(credAfterChange.kind).toBe("vault");

    // Legacy p1: biometric copy upgrades cleanly through unlockWithLegacyPinKey.
    mgr.clearCachedPassphrase();
    const pinKey = fake.registerLegacyPinKey(pin2);
    await SecureStore.setItemAsync(SECURE_STORE_KEK_KEY, "p1:" + bytesToHex(pinKey));
    await SecureStore.setItemAsync(SECURE_STORE_KEK_BIO_FORMAT_KEY, "p1");
    await fake.bioByteStore.deleteBiometricSecret(BIO_SECRET_ALIAS);
    await SecureStore.setItemAsync(SECURE_STORE_KEK_MODE_KEY, "pin_biometric");

    const legacyBioCred = await mgr.getDbUnlockCredential();
    expect(legacyBioCred.kind).toBe("vault");
    expect(fake.calls.unlockWithLegacyPinKey).toBe(1);
    expect(await SecureStore.getItemAsync(SECURE_STORE_KEK_BIO_FORMAT_KEY)).toBe("p2");

    // Pending KDF upgrade rewraps envelope automatically on PIN unlock.
    mgr.clearCachedPassphrase();
    fake.setForceNeedsKdfUpgrade(true);
    const upgradedCred = await mgr.getDbUnlockCredential({ pin: pin2 });
    expect(upgradedCred.kind).toBe("vault");
    expect(fake.calls.rewrapEnvelope).toBe(2);
  });

  it("falls back to JS path cleanly when native vault returns unsupported_backend", async () => {
    const fake = makeFakeNativeVault();
    fake.setForceBackend("software");
    const mgr = new KekManager({
      nativeVault: fake.bridge,
      biometricByteStore: fake.bioByteStore,
    });
    const pin = freshPin();

    await mgr.createKek(pin);
    expect(fake.calls.sealNewEnvelope).toBe(1);

    const cred = await mgr.getDbUnlockCredential();
    expect(cred.kind).toBe("bytes");

    mgr.clearCachedPassphrase();
    const cred2 = await mgr.getDbUnlockCredential({ pin });
    expect(cred2.kind).toBe("bytes");
  });
});
