import { beforeEach, describe, expect, it, vi } from "vitest";
import * as SecureStore from "expo-secure-store";
import { gcm } from "@noble/ciphers/aes.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { randomBytes } from "@noble/hashes/utils.js";

import { base64ToBytes, bytesToBase64, bytesToText, textToBytes } from "@/lib/crypto/encoding";
import { bytesToHex } from "@/lib/db/sql-utils";
import { AuthStore, type AuthTokenVaultBridge } from "@/lib/session/auth-store";

const AUTH_INFO = textToBytes("gdot/auth-tokens/v1");

function makeVaultBridge(kBytes: Uint8Array): {
  bridge: AuthTokenVaultBridge;
  sealCalls: string[];
  unsealCalls: string[];
} {
  const sealCalls: string[] = [];
  const unsealCalls: string[] = [];
  const bridge: AuthTokenVaultBridge = {
    sealAuthTokens: vi.fn(async (_handle: string, plaintextJson: string) => {
      sealCalls.push(plaintextJson);
      const salt = randomBytes(16);
      const nonce = randomBytes(12);
      const key = hkdf(sha256, textToBytes(bytesToHex(kBytes)), salt, AUTH_INFO, 32);
      const ct = gcm(key, nonce, AUTH_INFO).encrypt(textToBytes(plaintextJson));
      return JSON.stringify({ v: 1, saltB64: bytesToBase64(salt), nonceB64: bytesToBase64(nonce), ciphertextB64: bytesToBase64(ct) });
    }),
    unsealAuthTokens: vi.fn(async (_handle: string, sealedJson: string) => {
      unsealCalls.push(sealedJson);
      const obj = JSON.parse(sealedJson) as { v: number; saltB64: string; nonceB64: string; ciphertextB64: string };
      if (obj.v !== 1) return null;
      const key = hkdf(sha256, textToBytes(bytesToHex(kBytes)), base64ToBytes(obj.saltB64), AUTH_INFO, 32);
      return bytesToText(gcm(key, base64ToBytes(obj.nonceB64), AUTH_INFO).decrypt(base64ToBytes(obj.ciphertextB64)));
    }),
  };
  return { bridge, sealCalls, unsealCalls };
}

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

describe("AuthStore D-03 unlockWithNativeVault", () => {
  beforeEach(() => {
    (SecureStore as { __resetSecureStoreStub?: () => void }).__resetSecureStoreStub?.();
  });

  it("seals and unseals full tokens strictly via native vault bridge and clears handle on lock", async () => {
    const k = randomBytes(32);
    const { bridge, sealCalls, unsealCalls } = makeVaultBridge(k);
    const store = new AuthStore({ nativeTokenVault: bridge });
    const auth = makeAuth();

    await store.unlockWithNativeVault("nv-7");
    await store.setTokens(auth);
    expect(sealCalls.length).toBe(1);

    const sealedRaw = await SecureStore.getItemAsync("gdot.auth.sealed");
    expect(sealedRaw).not.toBeNull();
    expect(sealedRaw).not.toContain(auth.accessToken);
    expect(await SecureStore.getItemAsync("gdot.auth.access")).toBeNull();

    store.lock();
    expect(await store.getAccessToken()).toBeNull();

    // Fresh AuthStore using the same native vault unseals seamlessly.
    const store2 = new AuthStore({ nativeTokenVault: bridge });
    await store2.unlockWithNativeVault("nv-7");
    expect(unsealCalls.length).toBe(1);
    expect(await store2.getAccessToken()).toBe(auth.accessToken);
    expect(await store2.getRefreshToken()).toBe(auth.refreshToken);
  });

  it("stays byte-for-byte compatible with the JS unlock() format", async () => {
    const k = randomBytes(32);
    const { bridge } = makeVaultBridge(k);
    const jsStore = new AuthStore({ nativeTokenVault: null });
    const vaultStore = new AuthStore({ nativeTokenVault: bridge });
    const auth = makeAuth();

    // Seal in JS, unseal in native vault.
    await jsStore.unlock(k);
    await jsStore.setTokens(auth);
    await vaultStore.unlockWithNativeVault("nv-1");
    expect(await vaultStore.getAccessToken()).toBe(auth.accessToken);
    expect(await vaultStore.getRefreshToken()).toBe(auth.refreshToken);

    // Seal in native vault, unseal in JS.
    const auth2 = makeAuth();
    await vaultStore.setTokens(auth2);
    const jsStore2 = new AuthStore({ nativeTokenVault: null });
    await jsStore2.unlock(k);
    expect(await jsStore2.getAccessToken()).toBe(auth2.accessToken);
    expect(await jsStore2.getRefreshToken()).toBe(auth2.refreshToken);
  });
});
