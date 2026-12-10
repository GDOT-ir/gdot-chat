/**
 * Test-only: a fast, deterministic stand-in for Argon2id (HMAC-SHA256 of the PIN, keyed by salt
 * and settings) for tests that make many PIN attempts. The real KDF has its own tests.
 */
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";

import { setPinArgon2DeriveForTests, type PinArgon2Params } from "@/lib/crypto/pin-argon2";

export function useFastPinKdf(): void {
  setPinArgon2DeriveForTests(async (password: Uint8Array, salt: Uint8Array, p: PinArgon2Params) => {
    const key = new Uint8Array([...salt, ...new TextEncoder().encode(`${p.m}:${p.t}:${p.p}`)]);
    return hmac(sha256, key, password).slice(0, p.dkLen);
  });
}

export function useRealPinKdf(): void {
  setPinArgon2DeriveForTests(null);
}
