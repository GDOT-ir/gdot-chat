import { argon2id as nobleArgon2id } from "@noble/hashes/argon2.js";
import { scrypt as nobleScrypt } from "@noble/hashes/scrypt.js";

const subtle = {
  importKey: async () => ({}) as CryptoKey,
  encrypt: async () => new ArrayBuffer(0),
  decrypt: async () => new ArrayBuffer(0),
  sign: async () => new ArrayBuffer(0),
  digest: async () => new ArrayBuffer(0),
} as unknown as SubtleCrypto;

let failNextScrypt = false;

/** Test-only: make the next scrypt callback fail (native unavailable). */
export function setQuickCryptoScryptFailForTests(fail: boolean): void {
  failNextScrypt = fail;
}

/** Vitest stand-in for react-native-quick-crypto.scrypt (OpenSSL path). */
export function scrypt(
  password: Uint8Array,
  salt: Uint8Array,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem?: number },
  callback: (err: Error | null, key?: Uint8Array) => void,
): void {
  if (failNextScrypt) {
    failNextScrypt = false;
    Promise.resolve().then(() =>
      callback(new Error("simulated native scrypt failure")),
    );
    return;
  }
  try {
    const key = nobleScrypt(password, salt, {
      N: options.N,
      r: options.r,
      p: options.p,
      dkLen: keylen,
    });
    Promise.resolve().then(() => callback(null, key));
  } catch (e) {
    Promise.resolve().then(() =>
      callback(e instanceof Error ? e : new Error(String(e))),
    );
  }
}

let failNextArgon2 = false;
let argon2Missing = false;
/** Calls the stub's argon2 received (tests assert native params, never noble on a phone). */
export const argon2CallsForTests: { algorithm: string; memory: number; passes: number; parallelism: number }[] = [];

/** Test-only: make the next argon2 callback fail (OpenSSL KDF error). */
export function setQuickCryptoArgon2FailForTests(fail: boolean): void {
  failNextArgon2 = fail;
}

/** Test-only: argon2 throws synchronously like a dev client without the Argon2 HybridObject. */
export function setQuickCryptoArgon2MissingForTests(missing: boolean): void {
  argon2Missing = missing;
}

/** Vitest stand-in for react-native-quick-crypto.argon2 (OpenSSL path), noble-backed. */
export function argon2(
  algorithm: string,
  params: {
    message: Uint8Array;
    nonce: Uint8Array;
    parallelism: number;
    tagLength: number;
    memory: number;
    passes: number;
    version?: number;
  },
  callback: (err: Error | null, result: Uint8Array) => void,
): void {
  if (argon2Missing) throw new Error("NitroModules: HybridObject \"Argon2\" has not been registered");
  argon2CallsForTests.push({ algorithm, memory: params.memory, passes: params.passes, parallelism: params.parallelism });
  if (failNextArgon2) {
    failNextArgon2 = false;
    Promise.resolve().then(() => callback(new Error("simulated native argon2 failure"), new Uint8Array(0)));
    return;
  }
  if (algorithm !== "argon2id") throw new TypeError(`stub supports argon2id only, got ${algorithm}`);
  try {
    const key = nobleArgon2id(params.message, params.nonce, {
      m: params.memory,
      t: params.passes,
      p: params.parallelism,
      dkLen: params.tagLength,
      version: params.version ?? 0x13,
    });
    Promise.resolve().then(() => callback(null, key));
  } catch (e) {
    Promise.resolve().then(() => callback(e instanceof Error ? e : new Error(String(e)), new Uint8Array(0)));
  }
}

export { subtle };
export default { subtle, scrypt, argon2 };
