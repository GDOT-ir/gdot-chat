/**
 * In-memory stand-in for the native module (KeyBackend kind "native") for unit and server-E2E
 * tests: keys are non-exportable (no accessor returns private material), the reported level is
 * configurable, and failures can be injected to exercise the facade's fallbacks.
 */
import { gcm } from "@noble/ciphers/aes.js";
import { p256 } from "@noble/curves/nist.js";

import { concatBytes } from "@/lib/identity/bytes";
import { HardwareKeyError, type KeyBackend } from "@/lib/identity/hardware-keys";
import { p256PublicFromPrivate, signP256Software } from "@/lib/identity/signatures";
import type { HwLevel } from "@/lib/identity/types";

type Key = { kind: "sign" | "wrap"; secret: Uint8Array; level: HwLevel };

export class MemoryNativeKeyBackend implements KeyBackend {
  readonly kind = "native" as const;
  private keys = new Map<string, Key>();
  calls: string[] = [];
  /** Inject failures: method name → error to throw (once if `once`). */
  failures = new Map<string, { error: Error; once: boolean }>();
  /** Return a signature that does not verify (broken hardware). */
  corruptSignatures = false;
  /** Aliases the "OS" invalidated (screen lock changed): every use fails like the native bridge. */
  private invalidated = new Set<string>();

  constructor(public level: HwLevel = "STRONGBOX") {}

  private maybeFail(method: string) {
    this.calls.push(method);
    const f = this.failures.get(method);
    if (f) {
      if (f.once) this.failures.delete(method);
      throw f.error;
    }
  }

  failNext(method: string, error = new Error(`simulated native ${method} failure`)) {
    this.failures.set(method, { error, once: true });
  }

  failAlways(method: string, error = new Error(`simulated native ${method} failure`)) {
    this.failures.set(method, { error, once: false });
  }

  /** Simulate the OS invalidating a key (Android KeyPermanentlyInvalidatedException / iOS SE reset). */
  invalidate(alias: string) {
    this.invalidated.add(alias);
  }

  private checkValid(alias: string) {
    if (this.invalidated.has(alias))
      throw Object.assign(new Error(`KeyInvalidated: key ${alias} was permanently invalidated (screen lock changed)`), { code: "KeyInvalidated" });
  }

  get aliases(): string[] {
    return [...this.keys.keys()];
  }

  async bestAvailableLevel() {
    this.maybeFail("bestAvailableLevel");
    return this.level;
  }

  async generateSigningKey(alias: string) {
    this.maybeFail("generateSigningKey");
    if (this.keys.has(alias)) throw new HardwareKeyError("KEY_EXISTS", alias);
    const secret = p256.utils.randomPrivateKey();
    this.keys.set(alias, { kind: "sign", secret, level: this.level });
    return { publicKey: p256PublicFromPrivate(secret), level: this.level };
  }

  async getSigningPublicKey(alias: string) {
    const k = this.keys.get(alias);
    return k?.kind === "sign" ? p256PublicFromPrivate(k.secret) : null;
  }

  async sign(alias: string, data: Uint8Array) {
    this.maybeFail("sign");
    this.checkValid(alias);
    const k = this.keys.get(alias);
    if (k?.kind !== "sign") throw new HardwareKeyError("KEY_NOT_FOUND", alias);
    const sig = signP256Software(k.secret, data);
    if (this.corruptSignatures) sig[5] ^= 0xff;
    return sig;
  }

  async generateWrapKey(alias: string) {
    this.maybeFail("generateWrapKey");
    if (this.keys.has(alias)) throw new HardwareKeyError("KEY_EXISTS", alias);
    this.keys.set(alias, { kind: "wrap", secret: crypto.getRandomValues(new Uint8Array(32)), level: this.level });
    return this.level;
  }

  async wrap(alias: string, plaintext: Uint8Array, aad: Uint8Array) {
    this.maybeFail("wrap");
    this.checkValid(alias);
    const k = this.keys.get(alias);
    if (k?.kind !== "wrap") throw new HardwareKeyError("KEY_NOT_FOUND", alias);
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    return concatBytes(Uint8Array.of(0x02), nonce, gcm(k.secret, nonce, aad).encrypt(plaintext));
  }

  async unwrap(alias: string, blob: Uint8Array, aad: Uint8Array) {
    this.maybeFail("unwrap");
    this.checkValid(alias);
    const k = this.keys.get(alias);
    if (k?.kind !== "wrap") throw new HardwareKeyError("KEY_NOT_FOUND", alias);
    return gcm(k.secret, blob.slice(1, 13), aad).decrypt(blob.slice(13));
  }

  async hasKey(alias: string) {
    this.maybeFail("hasKey");
    return this.keys.has(alias);
  }

  async securityLevel(alias: string) {
    return this.keys.get(alias)?.level ?? null;
  }

  async deleteKey(alias: string) {
    this.maybeFail("deleteKey");
    this.keys.delete(alias);
    this.invalidated.delete(alias);
  }
}
