/**
 * Cross-language guard: the native media decryptors (Android GencCrypto.kt, iOS GencCrypto.swift)
 * must derive the SEC-100 nonce exactly like lib/crypto/media-aead.ts. The shared fixture
 * lib/crypto/fixtures/media-nonce-v2-vectors.json was produced by the real JS encryptChunk.
 * This test fails if the JS side drifts from the fixture; the Android unit test
 * (GencCryptoTest.decryptChunk_decryptsRealJsVectors) and the iOS vector harness
 * (modules/gdot-encrypted-media/ios-tests/GencCryptoVectorsTest.swift) fail if a native side drifts.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { chunkNonce, decryptChunk, encryptChunk } from "@/lib/crypto/media-aead";

type Vector = {
  attachmentId: string;
  chunkIndex: number;
  chunkCount: number;
  plaintextSize: number;
  keyHex: string;
  noncePrefixHex: string;
  nonceHex: string;
  plaintextHex: string;
  ciphertextHex: string;
};

const root = path.resolve(import.meta.dirname, "../..");
const fixture = JSON.parse(
  readFileSync(path.join(root, "lib/crypto/fixtures/media-nonce-v2-vectors.json"), "utf8"),
) as { vectors: Vector[] };
const bytes = (hex: string) => new Uint8Array(Buffer.from(hex, "hex"));
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

describe("media nonce v2 cross-language vectors", () => {
  it("has vectors, including a multi-byte UTF-8 attachment id and a non-zero chunk index", () => {
    expect(fixture.vectors.length).toBeGreaterThanOrEqual(4);
    expect(fixture.vectors.some((v) => /[^\x00-\x7f]/.test(v.attachmentId))).toBe(true);
    expect(fixture.vectors.some((v) => v.chunkIndex > 0)).toBe(true);
  });

  it("JS encryptChunk still produces exactly the fixture ciphertext and nonce", () => {
    for (const v of fixture.vectors) {
      const nonce = chunkNonce(bytes(v.noncePrefixHex), v.chunkIndex, v.attachmentId);
      expect(hex(nonce), v.attachmentId + "#" + v.chunkIndex).toBe(v.nonceHex);
      const ct = encryptChunk({
        key: bytes(v.keyHex),
        noncePrefix: bytes(v.noncePrefixHex),
        attachmentId: v.attachmentId,
        chunkIndex: v.chunkIndex,
        chunkCount: v.chunkCount,
        plaintextSize: v.plaintextSize,
        plaintext: bytes(v.plaintextHex),
      });
      expect(hex(ct), v.attachmentId + "#" + v.chunkIndex).toBe(v.ciphertextHex);
      const plain = decryptChunk({
        key: bytes(v.keyHex),
        noncePrefix: bytes(v.noncePrefixHex),
        attachmentId: v.attachmentId,
        chunkIndex: v.chunkIndex,
        chunkCount: v.chunkCount,
        plaintextSize: v.plaintextSize,
        ciphertext: bytes(v.ciphertextHex),
      });
      expect(hex(plain)).toBe(v.plaintextHex);
    }
  });

  it("native Android and iOS decryptors carry every fixture vector and use the v2 nonce", () => {
    const android = readFileSync(
      path.join(root, "modules/gdot-encrypted-media/android/src/test/java/expo/modules/gdotencryptedmedia/GencCryptoTest.kt"),
      "utf8",
    );
    expect(android).toContain("lib/crypto/fixtures/media-nonce-v2-vectors.json");
    expect(android).not.toContain("encryptLikeJs");
    const ios = readFileSync(
      path.join(root, "modules/gdot-encrypted-media/ios-tests/GencCryptoVectorsTest.swift"),
      "utf8",
    );
    for (const v of fixture.vectors) {
      const bytesOf = (h: string) =>
        Array.from(bytes(h), (b) => "0x" + b.toString(16).padStart(2, "0")).join(", ");
      expect(ios).toContain(bytesOf(v.ciphertextHex));
      expect(ios).toContain(bytesOf(v.nonceHex));
      expect(ios).toContain(JSON.stringify(v.attachmentId));
    }
    for (const f of [
      "modules/gdot-encrypted-media/android/src/main/java/expo/modules/gdotencryptedmedia/GencCrypto.kt",
      "modules/gdot-encrypted-media/ios/GencCrypto.swift",
    ]) {
      const src = readFileSync(path.join(root, f), "utf8");
      expect(src, f).toContain("gdot-media-nonce-v2");
    }
  });
});
