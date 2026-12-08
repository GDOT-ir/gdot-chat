/** Adapter: modules/gdot-hardware-keys (base64 bridge) → KeyBackend (bytes). */
import type { GdotHardwareKeysNative } from "gdot-hardware-keys";

import { base64ToBytes, bytesToBase64 } from "@/lib/crypto/encoding";

import { HardwareKeyError, isKeyInvalidatedError, type KeyBackend } from "./hardware-keys";
import type { HwLevel } from "./types";

const LEVELS: readonly HwLevel[] = ["SE", "STRONGBOX", "TEE", "SOFTWARE"];

function level(v: unknown): HwLevel {
  if (typeof v === "string" && (LEVELS as readonly string[]).includes(v)) return v as HwLevel;
  throw new Error(`native module returned an unknown security level: ${String(v)}`);
}

/** Native "key invalidated" (screen lock changed) → typed KEY_INVALIDATED; anything else unchanged. */
async function mapped<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (e) {
    if (isKeyInvalidatedError(e)) throw new HardwareKeyError("KEY_INVALIDATED", e instanceof Error ? e.message : String(e));
    throw e;
  }
}

export class NativeKeyBackend implements KeyBackend {
  readonly kind = "native" as const;

  constructor(private readonly native: GdotHardwareKeysNative) {}

  async bestAvailableLevel() {
    return level(await this.native.bestAvailableLevel());
  }

  async generateSigningKey(alias: string) {
    const r = await this.native.generateSigningKey(alias);
    return { publicKey: base64ToBytes(r.publicKey), level: level(r.level) };
  }

  async getSigningPublicKey(alias: string) {
    const r = await mapped(this.native.getSigningPublicKey(alias));
    return r ? base64ToBytes(r) : null;
  }

  async sign(alias: string, data: Uint8Array) {
    return base64ToBytes(await mapped(this.native.sign(alias, bytesToBase64(data))));
  }

  async generateWrapKey(alias: string) {
    return level(await this.native.generateWrapKey(alias));
  }

  async wrap(alias: string, plaintext: Uint8Array, aad: Uint8Array) {
    return base64ToBytes(await mapped(this.native.wrap(alias, bytesToBase64(plaintext), bytesToBase64(aad))));
  }

  async unwrap(alias: string, blob: Uint8Array, aad: Uint8Array) {
    return base64ToBytes(await mapped(this.native.unwrap(alias, bytesToBase64(blob), bytesToBase64(aad))));
  }

  hasKey(alias: string) {
    return this.native.hasKey(alias);
  }

  async securityLevel(alias: string) {
    const r = await this.native.securityLevel(alias);
    return r === null ? null : level(r);
  }

  deleteKey(alias: string) {
    return this.native.deleteKey(alias);
  }
}
