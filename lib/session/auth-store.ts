import { gcm } from "@noble/ciphers/aes.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import * as SecureStore from "expo-secure-store";
import nativeHardwareKeys, { type NativeKeyVaultBridge } from "gdot-hardware-keys";

import type { AuthResult } from "@/lib/api/api-types";
import { base64ToBytes, bytesToBase64, bytesToText, textToBytes } from "@/lib/crypto/encoding";
import { SECURE_STORE_AUTH_ACCESSIBILITY_MIGRATED_KEY } from "@/lib/db/constants";
import { WHEN_UNLOCKED_THIS_DEVICE_ONLY_OPTIONS } from "@/lib/db/kek/secure-storage";
import { bytesToAsciiHexBytes } from "@/lib/db/sql-utils";
import { activeNames } from "@/lib/servers/active-profile";

// Round 4: per server profile (the default profile keeps the old key names).
const SEALED_TOKENS_KEY = activeNames().secureKey("gdot.auth.sealed");
const NOTIFY_TOKEN_KEY = activeNames().secureKey("gdot.auth.notify");
const NOTIFY_TOKEN_EXPIRES_KEY = activeNames().secureKey("gdot.auth.notifyExpires");
// Legacy plaintext keys — never written by split-scope AuthStore; migrated & deleted on unlock.
const LEGACY_ACCESS_TOKEN_KEY = activeNames().secureKey("gdot.auth.access");
const LEGACY_REFRESH_TOKEN_KEY = activeNames().secureKey("gdot.auth.refresh");
const LEGACY_ACCESS_TOKEN_EXPIRES_KEY = activeNames().secureKey("gdot.auth.accessExpires");
const USER_ID_KEY = activeNames().secureKey("gdot.auth.userId");
const DEVICE_ID_KEY = activeNames().secureKey("gdot.auth.deviceId");
const AUTH_ACCESSIBILITY_MIGRATED_KEY = activeNames().secureKey(SECURE_STORE_AUTH_ACCESSIBILITY_MIGRATED_KEY);
const MIGRATED_AUTH_IDENTIFIER_KEYS = Object.freeze([USER_ID_KEY, DEVICE_ID_KEY] as const);

const SEALED_VERSION = 1;
const SEALED_INFO = textToBytes("gdot/auth-tokens/v1");
const SEALED_AAD = textToBytes("gdot/auth-tokens/v1");
const SALT_BYTES = 16;
const NONCE_BYTES = 12;

/**
 * N4-09 Option 3 (Split-Scope Auth Tokens):
 * - Full session tokens (accessToken, refreshToken, accessTokenExpiresAt) are encrypted with
 *   AES-256-GCM under a key derived via HKDF-SHA256 from the app unlocked KEK/DB key (K), and
 *   stored only as ciphertext under gdot.auth.sealed. Plaintext full tokens are NEVER written to
 *   SecureStore and are cleared from memory immediately on lock().
 * - The narrow-scope background wake token (notifyToken, scope: notify only) is stored in
 *   SecureStore with WHEN_UNLOCKED_THIS_DEVICE_ONLY so the native background WebSocket service
 *   can receive content-free "New encrypted message" alerts while the app is locked, without any
 *   ability to read, send, ack, or modify account data.
 */
export const REFRESH_TOKEN_SECURE_STORE_OPTIONS: SecureStore.SecureStoreOptions =
  WHEN_UNLOCKED_THIS_DEVICE_ONLY_OPTIONS;

export const ACCESS_TOKEN_SECURE_STORE_OPTIONS: SecureStore.SecureStoreOptions =
  WHEN_UNLOCKED_THIS_DEVICE_ONLY_OPTIONS;

export const NOTIFY_TOKEN_SECURE_STORE_OPTIONS: SecureStore.SecureStoreOptions =
  WHEN_UNLOCKED_THIS_DEVICE_ONLY_OPTIONS;

/**
 * SEC-44 Option 1: Non-secret identifiers (userId, deviceId) only.
 * AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY keeps them excluded from iCloud/computer backups while still
 * allowing background sync and notifications to read them after first unlock when the screen is locked.
 * Never use this option for tokens, keys, or secret material.
 */
export const AUTH_IDENTIFIER_SECURE_STORE_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

export interface AuthAccessibilityMigrationResult {
  alreadyComplete: boolean;
  complete: boolean;
  migrated: string[];
  failed: string[];
}

type AuthAccessibilityMarker = { v: 1; complete: boolean; done: string[] };

function parseAuthAccessibilityMarker(raw: string | null): AuthAccessibilityMarker | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<AuthAccessibilityMarker>;
    if (
      parsed &&
      parsed.v === 1 &&
      typeof parsed.complete === "boolean" &&
      Array.isArray(parsed.done) &&
      parsed.done.every((k) => typeof k === "string")
    ) {
      return { v: 1, complete: parsed.complete, done: parsed.done };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * One-time, idempotent, crash-safe migration rewriting existing userId / deviceId SecureStore
 * items with AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY (iOS applies kSecAttrAccessible at write time).
 */
export async function migrateAuthIdentifierAccessibility(): Promise<AuthAccessibilityMigrationResult> {
  const existing = parseAuthAccessibilityMarker(
    await SecureStore.getItemAsync(AUTH_ACCESSIBILITY_MIGRATED_KEY).catch(() => null),
  );
  if (existing?.complete) {
    return { alreadyComplete: true, complete: true, migrated: [], failed: [] };
  }

  const done = new Set<string>(existing?.done ?? []);
  const migrated: string[] = [];
  const failed: string[] = [];

  for (const key of MIGRATED_AUTH_IDENTIFIER_KEYS) {
    if (done.has(key)) continue;
    try {
      const value = await SecureStore.getItemAsync(key);
      if (value === null) {
        done.add(key);
        continue;
      }
      await SecureStore.setItemAsync(key, value, AUTH_IDENTIFIER_SECURE_STORE_OPTIONS);
      const verify = await SecureStore.getItemAsync(key);
      if (verify !== value) {
        failed.push(key);
        continue;
      }
      done.add(key);
      migrated.push(key);
      await SecureStore.setItemAsync(
        AUTH_ACCESSIBILITY_MIGRATED_KEY,
        JSON.stringify({ v: 1, complete: false, done: [...done] } satisfies AuthAccessibilityMarker),
        REFRESH_TOKEN_SECURE_STORE_OPTIONS,
      );
    } catch {
      failed.push(key);
    }
  }

  const complete = failed.length === 0;
  try {
    await SecureStore.setItemAsync(
      AUTH_ACCESSIBILITY_MIGRATED_KEY,
      JSON.stringify({ v: 1, complete, done: [...done] } satisfies AuthAccessibilityMarker),
      REFRESH_TOKEN_SECURE_STORE_OPTIONS,
    );
  } catch {
    return { alreadyComplete: false, complete: false, migrated, failed: [...failed, AUTH_ACCESSIBILITY_MIGRATED_KEY] };
  }

  return { alreadyComplete: false, complete, migrated, failed };
}

type SealedFullTokens = {
  accessToken: string;
  refreshToken: string;
  accessTokenExpiresAt: string;
};

type SealedTokenEnvelope = {
  v: typeof SEALED_VERSION;
  saltB64: string;
  nonceB64: string;
  ciphertextB64: string;
};

type AuthStoreListener = () => void;

function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  globalThis.crypto.getRandomValues(out);
  return out;
}

function sealFullTokens(kekBytes: Uint8Array, tokens: SealedFullTokens): string {
  const salt = randomBytes(SALT_BYTES);
  const nonce = randomBytes(NONCE_BYTES);
  const key = hkdf(sha256, kekBytes, salt, SEALED_INFO, 32);
  const plaintext = textToBytes(JSON.stringify(tokens));
  try {
    const ciphertext = gcm(key, nonce, SEALED_AAD).encrypt(plaintext);
    const envelope: SealedTokenEnvelope = {
      v: SEALED_VERSION,
      saltB64: bytesToBase64(salt),
      nonceB64: bytesToBase64(nonce),
      ciphertextB64: bytesToBase64(ciphertext),
    };
    return JSON.stringify(envelope);
  } finally {
    key.fill(0);
    plaintext.fill(0);
  }
}

function unsealFullTokens(kekBytes: Uint8Array, raw: string): SealedFullTokens | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const env = parsed as Partial<SealedTokenEnvelope>;
  if (
    env.v !== SEALED_VERSION ||
    typeof env.saltB64 !== "string" ||
    typeof env.nonceB64 !== "string" ||
    typeof env.ciphertextB64 !== "string"
  ) {
    return null;
  }
  const salt = base64ToBytes(env.saltB64);
  const nonce = base64ToBytes(env.nonceB64);
  const ciphertext = base64ToBytes(env.ciphertextB64);
  const key = hkdf(sha256, kekBytes, salt, SEALED_INFO, 32);
  let plaintext: Uint8Array | null = null;
  try {
    plaintext = gcm(key, nonce, SEALED_AAD).decrypt(ciphertext);
    const obj = JSON.parse(bytesToText(plaintext)) as Partial<SealedFullTokens>;
    if (typeof obj.accessToken !== "string" || typeof obj.refreshToken !== "string") {
      return null;
    }
    return {
      accessToken: obj.accessToken,
      refreshToken: obj.refreshToken,
      accessTokenExpiresAt:
        typeof obj.accessTokenExpiresAt === "string"
          ? obj.accessTokenExpiresAt
          : (jwtExpiresAtIso(obj.accessToken) ?? ""),
    };
  } catch {
    return null;
  } finally {
    key.fill(0);
    plaintext?.fill(0);
  }
}

export type AuthTokenVaultBridge = Pick<NativeKeyVaultBridge, "sealAuthTokens" | "unsealAuthTokens">;

function defaultAuthTokenVault(): AuthTokenVaultBridge | null {
  const m = nativeHardwareKeys as Partial<NativeKeyVaultBridge> | null;
  if (m && typeof m.sealAuthTokens === "function" && typeof m.unsealAuthTokens === "function") {
    return m as AuthTokenVaultBridge;
  }
  return null;
}

export class AuthStore {
  private readonly sessionExpiredHandlers = new Set<AuthStoreListener>();
  private readonly tokensUpdatedHandlers = new Set<AuthStoreListener>();
  private readonly tokenVault: AuthTokenVaultBridge | null;
  private kekBytes: Uint8Array | null = null;
  private nativeVaultHandle: string | null = null;
  private memFull: SealedFullTokens | null = null;
  private unlocked = false;

  constructor(opts?: { nativeTokenVault?: AuthTokenVaultBridge | null }) {
    this.tokenVault =
      opts?.nativeTokenVault !== undefined ? opts.nativeTokenVault : defaultAuthTokenVault();
  }

  onSessionExpired(handler: AuthStoreListener): () => void {
    this.sessionExpiredHandlers.add(handler);
    return () => this.sessionExpiredHandlers.delete(handler);
  }

  onTokensUpdated(handler: AuthStoreListener): () => void {
    this.tokensUpdatedHandlers.add(handler);
    return () => this.tokensUpdatedHandlers.delete(handler);
  }

  private emitSessionExpired(): void {
    for (const handler of this.sessionExpiredHandlers) handler();
  }

  private emitTokensUpdated(): void {
    for (const handler of this.tokensUpdatedHandlers) handler();
  }

  isUnlocked(): boolean {
    return this.unlocked;
  }

  /**
   * Unlock full-session token storage with the unwrapped app KEK/DB key (passphrase).
   * - If full tokens were set in memory during pre-PIN onboarding, seals them into SecureStore.
   * - Otherwise unseals gdot.auth.sealed into memory.
   * - If legacy plaintext full tokens exist in SecureStore, migrates them into gdot.auth.sealed
   *   and deletes the legacy plaintext keys immediately.
   */
  async unlock(passphrase: string | Uint8Array): Promise<void> {
    if (!passphrase || passphrase.length === 0) return;
    if (this.kekBytes) {
      this.kekBytes.fill(0);
    }
    this.kekBytes =
      typeof passphrase === "string"
        ? textToBytes(passphrase)
        : bytesToAsciiHexBytes(passphrase);
    this.nativeVaultHandle = null;
    this.unlocked = true;
    await this.finishUnlock();
  }

  /**
   * D-03 / SEC-09 Phase 2: unlock full-session token storage using an opaque native key-vault
   * handle. Sealing/unsealing runs strictly inside native Kotlin/Swift — K never enters Hermes.
   */
  async unlockWithNativeVault(vaultHandle: string): Promise<void> {
    if (!vaultHandle) return;
    if (!this.tokenVault) {
      throw new Error("Native key-vault auth-token bridge is unavailable in this build");
    }
    if (this.kekBytes) {
      this.kekBytes.fill(0);
      this.kekBytes = null;
    }
    this.nativeVaultHandle = vaultHandle;
    this.unlocked = true;
    await this.finishUnlock();
  }

  private async finishUnlock(): Promise<void> {
    if (this.memFull) {
      await this.persistSealedFullTokens(this.memFull);
      await this.deleteLegacyPlaintextKeys();
      return;
    }

    const sealed = await SecureStore.getItemAsync(SEALED_TOKENS_KEY);
    if (sealed) {
      const unsealed = await this.openSealedFullTokens(sealed);
      if (unsealed) {
        this.memFull = unsealed;
      }
      await this.deleteLegacyPlaintextKeys();
      return;
    }

    // One-time migration from legacy plaintext SecureStore keys.
    const legacyAccess = await SecureStore.getItemAsync(LEGACY_ACCESS_TOKEN_KEY);
    const legacyRefresh = await SecureStore.getItemAsync(LEGACY_REFRESH_TOKEN_KEY);
    if (legacyAccess && legacyRefresh) {
      const legacyExpires =
        (await SecureStore.getItemAsync(LEGACY_ACCESS_TOKEN_EXPIRES_KEY)) ??
        jwtExpiresAtIso(legacyAccess) ??
        "";
      this.memFull = {
        accessToken: legacyAccess,
        refreshToken: legacyRefresh,
        accessTokenExpiresAt: legacyExpires,
      };
      await this.persistSealedFullTokens(this.memFull);
      await this.deleteLegacyPlaintextKeys();
    }
  }

  private async openSealedFullTokens(raw: string): Promise<SealedFullTokens | null> {
    if (this.nativeVaultHandle && this.tokenVault) {
      const pt = await this.tokenVault.unsealAuthTokens(this.nativeVaultHandle, raw);
      if (!pt) return null;
      try {
        const obj = JSON.parse(pt) as Partial<SealedFullTokens>;
        if (typeof obj.accessToken !== "string" || typeof obj.refreshToken !== "string") return null;
        return {
          accessToken: obj.accessToken,
          refreshToken: obj.refreshToken,
          accessTokenExpiresAt:
            typeof obj.accessTokenExpiresAt === "string"
              ? obj.accessTokenExpiresAt
              : (jwtExpiresAtIso(obj.accessToken) ?? ""),
        };
      } catch {
        return null;
      }
    }
    if (!this.kekBytes) return null;
    return unsealFullTokens(this.kekBytes, raw);
  }

  /**
   * Lock full-session tokens: zeroizes the in-memory KEK material and drops plaintext full tokens.
   * The narrow-scope notify token in SecureStore remains readable for locked background alerts.
   */
  lock(): void {
    if (this.kekBytes) {
      this.kekBytes.fill(0);
      this.kekBytes = null;
    }
    this.nativeVaultHandle = null;
    this.unlocked = false;
    this.memFull = null;
  }

  private async persistSealedFullTokens(tokens: SealedFullTokens): Promise<void> {
    let sealed: string;
    if (this.nativeVaultHandle && this.tokenVault) {
      sealed = await this.tokenVault.sealAuthTokens(this.nativeVaultHandle, JSON.stringify(tokens));
    } else if (this.kekBytes) {
      sealed = sealFullTokens(this.kekBytes, tokens);
    } else {
      return;
    }
    await SecureStore.setItemAsync(
      SEALED_TOKENS_KEY,
      sealed,
      REFRESH_TOKEN_SECURE_STORE_OPTIONS,
    );
  }

  private async deleteLegacyPlaintextKeys(): Promise<void> {
    await SecureStore.deleteItemAsync(LEGACY_ACCESS_TOKEN_KEY);
    await SecureStore.deleteItemAsync(LEGACY_REFRESH_TOKEN_KEY);
    await SecureStore.deleteItemAsync(LEGACY_ACCESS_TOKEN_EXPIRES_KEY);
  }

  async getAccessToken(): Promise<string | null> {
    return this.memFull?.accessToken ?? null;
  }

  async getRefreshToken(): Promise<string | null> {
    return this.memFull?.refreshToken ?? null;
  }

  async getAccessTokenExpiresAt(): Promise<string | null> {
    if (!this.memFull) return null;
    if (this.memFull.accessTokenExpiresAt) return this.memFull.accessTokenExpiresAt;
    if (isOfflineToken(this.memFull.accessToken)) return null;
    return jwtExpiresAtIso(this.memFull.accessToken);
  }

  /** Readable while locked so the native background wake service can connect to /hubs/notify. */
  async getNotifyToken(): Promise<string | null> {
    return SecureStore.getItemAsync(NOTIFY_TOKEN_KEY);
  }

  async getNotifyTokenExpiresAt(): Promise<string | null> {
    const stored = await SecureStore.getItemAsync(NOTIFY_TOKEN_EXPIRES_KEY);
    if (stored) return stored;
    const token = await this.getNotifyToken();
    if (!token || isOfflineToken(token)) return null;
    return jwtExpiresAtIso(token);
  }

  async setNotifyToken(notifyToken: string, expiresAt?: string | null): Promise<void> {
    await SecureStore.setItemAsync(
      NOTIFY_TOKEN_KEY,
      notifyToken,
      NOTIFY_TOKEN_SECURE_STORE_OPTIONS,
    );
    const exp = expiresAt ?? jwtExpiresAtIso(notifyToken);
    if (exp) {
      await SecureStore.setItemAsync(
        NOTIFY_TOKEN_EXPIRES_KEY,
        exp,
        NOTIFY_TOKEN_SECURE_STORE_OPTIONS,
      );
    }
    this.emitTokensUpdated();
  }

  async getDeviceId(): Promise<string | null> {
    return SecureStore.getItemAsync(DEVICE_ID_KEY);
  }

  async getUserId(): Promise<string | null> {
    return SecureStore.getItemAsync(USER_ID_KEY);
  }

  async setTokens(auth: AuthResult): Promise<void> {
    this.memFull = {
      accessToken: auth.accessToken,
      refreshToken: auth.refreshToken,
      accessTokenExpiresAt: auth.accessTokenExpiresAt,
    };

    if (this.unlocked && (this.nativeVaultHandle || this.kekBytes)) {
      await this.persistSealedFullTokens(this.memFull);
      await this.deleteLegacyPlaintextKeys();
    }
    // If called before unlock (pre-PIN onboarding), full tokens stay in memory only until unlock()
    // seals them; plaintext full tokens are never written to SecureStore.

    if (auth.notifyToken) {
      await SecureStore.setItemAsync(
        NOTIFY_TOKEN_KEY,
        auth.notifyToken,
        NOTIFY_TOKEN_SECURE_STORE_OPTIONS,
      );
      const notifyExp = auth.notifyTokenExpiresAt ?? jwtExpiresAtIso(auth.notifyToken);
      if (notifyExp) {
        await SecureStore.setItemAsync(
          NOTIFY_TOKEN_EXPIRES_KEY,
          notifyExp,
          NOTIFY_TOKEN_SECURE_STORE_OPTIONS,
        );
      }
    }

    await SecureStore.setItemAsync(USER_ID_KEY, auth.userId, AUTH_IDENTIFIER_SECURE_STORE_OPTIONS);
    await SecureStore.setItemAsync(DEVICE_ID_KEY, auth.deviceId, AUTH_IDENTIFIER_SECURE_STORE_OPTIONS);
    this.emitTokensUpdated();
  }

  async clear(): Promise<void> {
    this.lock();
    await SecureStore.deleteItemAsync(SEALED_TOKENS_KEY);
    await SecureStore.deleteItemAsync(NOTIFY_TOKEN_KEY);
    await SecureStore.deleteItemAsync(NOTIFY_TOKEN_EXPIRES_KEY);
    await this.deleteLegacyPlaintextKeys();
    await SecureStore.deleteItemAsync(USER_ID_KEY);
    await SecureStore.deleteItemAsync(DEVICE_ID_KEY);
    await SecureStore.deleteItemAsync(AUTH_ACCESSIBILITY_MIGRATED_KEY);
  }

  private accMigrationInflight: Promise<AuthAccessibilityMigrationResult> | null = null;

  migrateAccessibilityIfNeeded(): Promise<AuthAccessibilityMigrationResult> {
    if (!this.accMigrationInflight) {
      this.accMigrationInflight = migrateAuthIdentifierAccessibility().finally(() => {
        this.accMigrationInflight = null;
      });
    }
    return this.accMigrationInflight;
  }

  async clearSessionExpired(): Promise<void> {
    await this.clear();
    this.emitSessionExpired();
  }

  async isLoggedIn(): Promise<boolean> {
    if (this.memFull) return !isOfflineToken(this.memFull.accessToken);
    const sealed = await SecureStore.getItemAsync(SEALED_TOKENS_KEY);
    if (sealed !== null) return true;
    const legacy = await SecureStore.getItemAsync(LEGACY_ACCESS_TOKEN_KEY);
    return legacy !== null && !isOfflineToken(legacy);
  }

  async hasOfflineTokens(): Promise<boolean> {
    if (this.memFull) return isOfflineToken(this.memFull.accessToken);
    const legacy = await SecureStore.getItemAsync(LEGACY_ACCESS_TOKEN_KEY);
    return isOfflineToken(legacy);
  }
}

export function isOfflineToken(token: string | null | undefined): boolean {
  return token?.startsWith("offline.") ?? false;
}

function jwtExpiresAtIso(accessToken: string): string | null {
  const parts = accessToken.split(".");
  if (parts.length < 2) return null;
  try {
    const base64 = parts[1]!.replace(/-/g, "+").replace(/_/g, "/");
    const payload = JSON.parse(globalThis.atob(base64)) as { exp?: number };
    if (typeof payload.exp !== "number") return null;
    return new Date(payload.exp * 1000).toISOString();
  } catch {
    return null;
  }
}

export const authStore = new AuthStore();
