/**
 * Facade over device-bound keys (Phase 1 step 2).
 *
 *  - native   : modules/gdot-hardware-keys — Secure Enclave (iOS), StrongBox or TEE (Android).
 *  - software : `software-keys.ts` — P-256 / AES-GCM keys in the OS secure storage. Used ONLY when
 *               the device genuinely has no hardware backend at setup: no native module (web,
 *               Expo Go, old dev clients) or the native module itself reports "SOFTWARE" as the
 *               best level. Reported as "SOFTWARE" and flagged in the device list.
 *
 * Decision 2026-12-06 (3): a native key failure (generation, self-test, sign, wrap, unwrap) is a
 * HARD error — `HardwareKeyError("HARDWARE_FAILED")` — reported to `onHardwareFailure` listeners
 * so the UI can warn the user. There is no silent fallback to software keys any more.
 *
 * Round 3 decisions:
 *  - (6) a hardware key the OS erased because the screen lock changed ("KEY_INVALIDATED" from the
 *    native module) gets its own failure code and its own, clear user warning.
 *  - (3) no grandfathering: a phone whose keys sit in SOFTWARE storage although this device has a
 *    hardware backend is flagged by {@link HardwareKeys.auditSoftwareFallback} ("SOFTWARE_FALLBACK"
 *    → "this phone must be set up again"); keys are never silently moved between backends.
 *
 * Every new key is self-tested before use (sign→verify / wrap→unwrap). Wrapped blobs record which
 * backend made them, so they keep unwrapping after the preferred backend changes (e.g. a dev
 * client rebuilt with the native module), and callers can re-wrap onto the stronger backend.
 */
import { activeNames } from "@/lib/servers/active-profile";

import { concatBytes } from "./bytes";
import { isValidP256Public, verifyP256 } from "./signatures";
import type { HwLevel } from "./types";

/**
 * Round 4: the account keys (DSK, identity wrap) belong to the active server profile; the default
 * profile keeps the old aliases. The two local-lock keys below are shared by every profile.
 */
export const DSK_ALIAS = activeNames().dskAlias;
export const IDENTITY_WRAP_ALIAS = activeNames().idWrapAlias;
/** The active profile's own aliases — deleted when only this profile signs out. */
export const PROFILE_KEY_ALIASES = [DSK_ALIAS, IDENTITY_WRAP_ALIAS] as const;
/** Phase 2 round 2: wraps H, the hardware half of the local DB key envelope (lib/db/local-key-envelope). */
export const LOCAL_KEY_WRAP_ALIAS = "gdot.localkey.v1";

/**
 * Round 10 "envelope era" marker: a hardware wrap key that exists from the moment the hardware-
 * bound local key envelope was first written. While it exists, the old PIN-only blob is never
 * accepted again (an attacker cannot downgrade by deleting the envelope and restoring an old blob).
 */
export const LOCAL_ERA_ALIAS = "gdot.localera.v1";
/** Every alias of the active profile plus the shared lock keys — deleted on a full wipe. */
export const ALL_KEY_ALIASES = [DSK_ALIAS, IDENTITY_WRAP_ALIAS, LOCAL_KEY_WRAP_ALIAS, LOCAL_ERA_ALIAS] as const;

export type BackendKind = "native" | "software";

export interface KeyBackend {
  readonly kind: BackendKind;
  bestAvailableLevel(): Promise<HwLevel>;
  generateSigningKey(alias: string): Promise<{ publicKey: Uint8Array; level: HwLevel }>;
  getSigningPublicKey(alias: string): Promise<Uint8Array | null>;
  /** ECDSA P-256 over SHA-256(data) → 64-byte r||s. */
  sign(alias: string, data: Uint8Array): Promise<Uint8Array>;
  generateWrapKey(alias: string): Promise<HwLevel>;
  wrap(alias: string, plaintext: Uint8Array, aad: Uint8Array): Promise<Uint8Array>;
  unwrap(alias: string, blob: Uint8Array, aad: Uint8Array): Promise<Uint8Array>;
  hasKey(alias: string): Promise<boolean>;
  securityLevel(alias: string): Promise<HwLevel | null>;
  deleteKey(alias: string): Promise<void>;
}

export type HardwareKeyErrorCode =
  | "KEY_EXISTS"
  | "KEY_NOT_FOUND"
  | "LEVEL_TOO_LOW"
  | "SELF_TEST_FAILED"
  | "BAD_BLOB"
  | "UNWRAP_FAILED"
  | "BACKEND_FAILED"
  /** The device's hardware backend failed (no software fallback, decision 2026-12-06 (3)). */
  | "HARDWARE_FAILED"
  /** The OS erased / invalidated the hardware key (screen lock changed or removed). */
  | "KEY_INVALIDATED"
  /** Keys live in software storage although this device has hardware: must be set up again. */
  | "SOFTWARE_FALLBACK";

export class HardwareKeyError extends Error {
  constructor(
    readonly code: HardwareKeyErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = "HardwareKeyError";
  }
}

export type HardwareKeyOperation = "setup" | "generate" | "self-test" | "sign" | "wrap" | "unwrap" | "audit";

/**
 * True for the native "key permanently invalidated" error (Android KeyPermanentlyInvalidatedException
 * / UnrecoverableKeyException, iOS Secure Enclave key no longer restorable) — bridged as code
 * "KeyInvalidated" (Android CodedException code; iOS message prefix) or already mapped.
 */
export function isKeyInvalidatedError(e: unknown): boolean {
  if (e instanceof HardwareKeyError) return e.code === "KEY_INVALIDATED";
  if (!e || typeof e !== "object") return false;
  const code = (e as { code?: unknown }).code;
  const message = (e as { message?: unknown }).message;
  return (
    (typeof code === "string" && /KeyInvalidated|KEY_INVALIDATED/i.test(code)) ||
    (typeof message === "string" && /KeyInvalidated|KEY_INVALIDATED/.test(message))
  );
}

/** What `onHardwareFailure` listeners get: enough for a clear user warning, no key material. */
export type HardwareFailure = {
  code: HardwareKeyErrorCode;
  operation: HardwareKeyOperation;
  alias: string | null;
  backend: BackendKind;
  message: string;
  at: number;
};

export type HardwareFailureListener = (failure: HardwareFailure) => void;

export const LEVEL_RANK: Record<HwLevel, number> = { SE: 3, STRONGBOX: 3, TEE: 2, SOFTWARE: 1 };

/** "GHW" + version 1 + backend (1 native, 2 software) + backend blob. */
const WRAP_MAGIC = [0x47, 0x48, 0x57, 0x01] as const;
const BACKEND_CODE: Record<BackendKind, number> = { native: 1, software: 2 };

export type HardwareKeysOptions = {
  native: KeyBackend | null;
  software: KeyBackend;
  /** Lowest acceptable level for new keys (decision: TEE allowed, software allowed but flagged). */
  minLevel?: HwLevel;
};

export type CreatedSigningKey = { publicKey: Uint8Array; level: HwLevel; backend: BackendKind };

function randomBytes(n: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(n));
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

export class HardwareKeys {
  private readonly minLevel: HwLevel;
  private chosen: KeyBackend | null = null;
  private choosing: Promise<KeyBackend> | null = null;
  private listeners: HardwareFailureListener[] = [];
  private failures: HardwareFailure[] = [];

  constructor(private readonly opts: HardwareKeysOptions) {
    this.minLevel = opts.minLevel ?? "SOFTWARE";
  }

  /** Subscribe to hard hardware-key failures (for the user warning). Returns unsubscribe. */
  onHardwareFailure(listener: HardwareFailureListener): () => void {
    this.listeners.push(listener);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== listener);
    };
  }

  /** Failures seen so far in this process (newest last) — a late-mounted UI can still warn. */
  recentFailures(): readonly HardwareFailure[] {
    return this.failures;
  }

  private fail(
    operation: HardwareKeyOperation,
    alias: string | null,
    backend: KeyBackend,
    cause: unknown,
  ): HardwareKeyError {
    const passthrough = cause instanceof HardwareKeyError && (cause.code === "LEVEL_TOO_LOW" || cause.code === "KEY_EXISTS");
    if (passthrough) return cause as HardwareKeyError;
    const detail = cause instanceof Error ? cause.message : String(cause);
    const code: HardwareKeyErrorCode =
      backend.kind === "native" ? (isKeyInvalidatedError(cause) ? "KEY_INVALIDATED" : "HARDWARE_FAILED") : "BACKEND_FAILED";
    return this.report(code, operation, alias, backend.kind, `${backend.kind} ${operation}${alias ? ` (${alias})` : ""} failed: ${detail}`);
  }

  private report(code: HardwareKeyErrorCode, operation: HardwareKeyOperation, alias: string | null, backend: BackendKind, message: string): HardwareKeyError {
    const err = new HardwareKeyError(code, message);
    const failure: HardwareFailure = { code, operation, alias, backend, message: err.message, at: Date.now() };
    this.failures = [...this.failures.slice(-19), failure];
    for (const l of this.listeners) {
      try {
        l(failure);
      } catch {
        /* a listener must not change the error */
      }
    }
    return err;
  }

  /**
   * Decision (3), no grandfathering: when this device HAS a hardware backend, any app key still in
   * software storage (made while hardware was unavailable or by an old build) means the phone is
   * not protected as required. Reports "SOFTWARE_FALLBACK" (UI: "set this phone up again") and
   * returns the affected aliases. Nothing is migrated silently.
   */
  async auditSoftwareFallback(aliases: readonly string[] = ALL_KEY_ALIASES): Promise<string[]> {
    const setup = await this.setupBackend();
    if (setup.kind !== "native") return [];
    const flagged: string[] = [];
    for (const a of aliases) if (await this.has(this.opts.software, a)) flagged.push(a);
    if (flagged.length)
      this.report(
        "SOFTWARE_FALLBACK",
        "audit",
        flagged.join(","),
        "software",
        `keys in software storage although secure hardware is available: ${flagged.join(", ")}`,
      );
    return flagged;
  }

  /**
   * The backend new keys go to, decided once per process: native unless the device has no native
   * module or the module reports SOFTWARE as its best level. A native module that cannot even
   * report its level is a hard error (not a reason to use software).
   */
  async setupBackend(): Promise<KeyBackend> {
    if (this.chosen) return this.chosen;
    if (!this.choosing) {
      this.choosing = (async () => {
        const native = this.opts.native;
        if (!native) return this.opts.software;
        let best: HwLevel;
        try {
          best = await native.bestAvailableLevel();
        } catch (e) {
          throw this.fail("setup", null, native, e);
        }
        return best === "SOFTWARE" ? this.opts.software : native;
      })();
    }
    try {
      this.chosen = await this.choosing;
      return this.chosen;
    } finally {
      this.choosing = null;
    }
  }

  /** Where new keys go (sync best guess until {@link setupBackend} has run). */
  get preferredBackend(): BackendKind {
    return (this.chosen ?? this.opts.native ?? this.opts.software).kind;
  }

  private backend(kind: BackendKind): KeyBackend | null {
    return kind === "native" ? this.opts.native : this.opts.software;
  }

  private async has(b: KeyBackend | null, alias: string): Promise<boolean> {
    if (!b) return false;
    try {
      return await b.hasKey(alias);
    } catch {
      return false;
    }
  }

  /** Which backend holds `alias` (native first). */
  async ownerOf(alias: string): Promise<KeyBackend | null> {
    if (await this.has(this.opts.native, alias)) return this.opts.native;
    if (await this.has(this.opts.software, alias)) return this.opts.software;
    return null;
  }

  private checkLevel(level: HwLevel): boolean {
    return LEVEL_RANK[level] >= LEVEL_RANK[this.minLevel];
  }

  async createSigningKey(alias: string): Promise<CreatedSigningKey> {
    if (await this.ownerOf(alias)) throw new HardwareKeyError("KEY_EXISTS", alias);
    const b = await this.setupBackend();
    let stage: HardwareKeyOperation = "generate";
    try {
      const { publicKey, level } = await b.generateSigningKey(alias);
      stage = "self-test";
      if (!isValidP256Public(publicKey)) throw new HardwareKeyError("SELF_TEST_FAILED", "public key is not on P-256");
      const probe = randomBytes(32);
      const sig = await b.sign(alias, probe);
      if (!verifyP256(publicKey, probe, sig)) throw new HardwareKeyError("SELF_TEST_FAILED", "signature does not verify");
      if (!this.checkLevel(level)) throw new HardwareKeyError("LEVEL_TOO_LOW", `${level} < ${this.minLevel}`);
      return { publicKey, level, backend: b.kind };
    } catch (e) {
      if (!(e instanceof HardwareKeyError && e.code === "KEY_EXISTS")) await b.deleteKey(alias).catch(() => undefined);
      throw this.fail(stage, alias, b, e);
    }
  }

  async signingPublicKey(alias: string): Promise<Uint8Array | null> {
    const b = await this.ownerOf(alias);
    return b ? b.getSigningPublicKey(alias) : null;
  }

  async sign(alias: string, data: Uint8Array): Promise<Uint8Array> {
    const b = await this.ownerOf(alias);
    if (!b) throw new HardwareKeyError("KEY_NOT_FOUND", alias);
    let sig: Uint8Array;
    try {
      sig = await b.sign(alias, data);
      if (sig.length !== 64) throw new Error(`signature is ${sig.length} bytes`);
    } catch (e) {
      throw this.fail("sign", alias, b, e);
    }
    return sig;
  }

  async securityLevel(alias: string): Promise<{ level: HwLevel; backend: BackendKind } | null> {
    const b = await this.ownerOf(alias);
    if (!b) return null;
    const level = await b.securityLevel(alias);
    return level ? { level, backend: b.kind } : null;
  }

  /** Make sure a wrap key exists on the setup backend; returns where it lives. */
  async ensureWrapKey(alias: string): Promise<{ level: HwLevel; backend: BackendKind }> {
    const b = await this.setupBackend();
    if (await this.has(b, alias)) {
      const level = (await b.securityLevel(alias)) ?? "SOFTWARE";
      return { level, backend: b.kind };
    }
    let stage: HardwareKeyOperation = "generate";
    try {
      const level = await b.generateWrapKey(alias);
      stage = "self-test";
      const probe = randomBytes(32);
      const aad = randomBytes(8);
      const back = await b.unwrap(alias, await b.wrap(alias, probe, aad), aad);
      if (!sameBytes(back, probe)) throw new HardwareKeyError("SELF_TEST_FAILED", "wrap round-trip mismatch");
      if (!this.checkLevel(level)) throw new HardwareKeyError("LEVEL_TOO_LOW", `${level} < ${this.minLevel}`);
      return { level, backend: b.kind };
    } catch (e) {
      if (!(e instanceof HardwareKeyError && e.code === "KEY_EXISTS")) await b.deleteKey(alias).catch(() => undefined);
      throw this.fail(stage, alias, b, e);
    }
  }

  /** Wrap with the preferred backend's key (created on demand). */
  async wrap(alias: string, plaintext: Uint8Array, aad: Uint8Array): Promise<Uint8Array> {
    const { backend } = await this.ensureWrapKey(alias);
    const b = this.backend(backend)!;
    let inner: Uint8Array;
    try {
      inner = await b.wrap(alias, plaintext, aad);
    } catch (e) {
      throw this.fail("wrap", alias, b, e);
    }
    return concatBytes(Uint8Array.from([...WRAP_MAGIC, BACKEND_CODE[backend]]), inner);
  }

  /** Which backend wrapped `blob` (null if it is not a facade blob). */
  static blobBackend(blob: Uint8Array): BackendKind | null {
    if (blob.length < 6 || WRAP_MAGIC.some((m, i) => blob[i] !== m)) return null;
    return blob[4] === BACKEND_CODE.native ? "native" : blob[4] === BACKEND_CODE.software ? "software" : null;
  }

  async unwrap(alias: string, blob: Uint8Array, aad: Uint8Array): Promise<Uint8Array> {
    const kind = HardwareKeys.blobBackend(blob);
    if (!kind) throw new HardwareKeyError("BAD_BLOB", "not a wrapped blob");
    const b = this.backend(kind);
    if (!b || !(await this.has(b, alias))) throw new HardwareKeyError("KEY_NOT_FOUND", `${kind}:${alias}`);
    try {
      return await b.unwrap(alias, blob.slice(5), aad);
    } catch (e) {
      // A native unwrap failure means the hardware key is unusable (invalidated, broken module) or
      // the blob was tampered with: either way the user is warned. Callers still get UNWRAP_FAILED.
      if (b.kind === "native") {
        const reported = this.fail("unwrap", alias, b, e);
        if (reported.code === "KEY_INVALIDATED") throw reported;
      }
      throw new HardwareKeyError("UNWRAP_FAILED", e instanceof Error ? e.message : String(e));
    }
  }

  /** True when `blob` was made by a weaker backend than the one new wraps would use (audit only — no silent re-wrap). */
  needsRewrap(blob: Uint8Array): boolean {
    const kind = HardwareKeys.blobBackend(blob);
    return kind !== null && kind !== this.preferredBackend;
  }

  async deleteKey(alias: string): Promise<void> {
    const errors: unknown[] = [];
    for (const b of [this.opts.native, this.opts.software]) {
      if (!b) continue;
      try {
        await b.deleteKey(alias);
      } catch (e) {
        errors.push(e);
      }
    }
    if (errors.length) throw new HardwareKeyError("BACKEND_FAILED", `delete ${alias}: ${errors.map(String).join("; ")}`);
  }

  /** Delete every app key on every backend (destructive sign-out). */
  async deleteAll(aliases: readonly string[] = ALL_KEY_ALIASES): Promise<void> {
    const errors: string[] = [];
    for (const a of aliases) {
      try {
        await this.deleteKey(a);
      } catch (e) {
        errors.push(String(e));
      }
    }
    if (errors.length) throw new HardwareKeyError("BACKEND_FAILED", errors.join("; "));
  }
}
