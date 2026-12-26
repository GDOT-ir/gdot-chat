import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  aes256GcmDecrypt,
  aes256GcmEncrypt,
  bytesToHex,
  createFastSha256,
  createNobleFastCryptoBackend,
  type FastCryptoBackend,
  fastHkdfSha256,
  fastHmacSha256,
  fastSha256,
  hexToBytes,
  setFastCryptoBackendForTests,
} from "@/lib/crypto/fast-crypto";
import { decryptChunk, encryptChunk, MediaAeadError } from "@/lib/crypto/media-aead";
import {
  computeRoutingTag,
  matchesRoutingTag,
  openMeshOuterPayload,
  sealMeshOuterPayload,
} from "@/lib/mesh/mesh-envelope";
import { computeStreamedFileSha256Hex, InMemoryMeshFileIO } from "@/lib/mesh/mesh-media-transfer";

function createNodeCryptoBackend(): FastCryptoBackend {
  return {
    name: "custom",
    aes256GcmEncrypt(key, nonce, plaintext, aad) {
      const cipher = createCipheriv("aes-256-gcm", key, nonce);
      if (aad && aad.length > 0) cipher.setAAD(aad);
      const part1 = cipher.update(plaintext);
      const part2 = cipher.final();
      const tag = cipher.getAuthTag();
      const out = new Uint8Array(part1.length + part2.length + tag.length);
      out.set(part1, 0);
      out.set(part2, part1.length);
      out.set(tag, part1.length + part2.length);
      return out;
    },
    aes256GcmDecrypt(key, nonce, ciphertextWithTag, aad) {
      if (ciphertextWithTag.length < 16) {
        throw new Error("AES-256-GCM ciphertext too short");
      }
      const split = ciphertextWithTag.length - 16;
      const ct = ciphertextWithTag.subarray(0, split);
      const tag = ciphertextWithTag.subarray(split);
      const decipher = createDecipheriv("aes-256-gcm", key, nonce);
      if (aad && aad.length > 0) decipher.setAAD(aad);
      decipher.setAuthTag(tag);
      const part1 = decipher.update(ct);
      const part2 = decipher.final();
      const out = new Uint8Array(part1.length + part2.length);
      out.set(part1, 0);
      out.set(part2, part1.length);
      return out;
    },
    sha256(data) {
      return new Uint8Array(createHash("sha256").update(data).digest());
    },
    createSha256() {
      const hasher = createHash("sha256");
      return {
        update(chunk: Uint8Array) {
          hasher.update(chunk);
        },
        digest(): Uint8Array {
          return new Uint8Array(hasher.digest());
        },
      };
    },
    hmacSha256(key, data) {
      return new Uint8Array(createHmac("sha256", key).update(data).digest());
    },
    hkdfSha256(ikm, salt, info, length) {
      return new Uint8Array(hkdfSync("sha256", ikm, salt, info, length));
    },
  };
}

const noble = createNobleFastCryptoBackend();
const nodeNative = createNodeCryptoBackend();
const backends: [string, FastCryptoBackend][] = [
  ["noble", noble],
  ["node:crypto", nodeNative],
];

afterEach(() => {
  setFastCryptoBackendForTests(null);
});

describe("PERF-31 fast-crypto adapter", () => {
  it("static guard: mesh and media files do not import @noble directly and quick-crypto install() is never called", () => {
    const repoRoot = process.cwd();
    const routed = [
      "lib/mesh/mesh-envelope.ts",
      "lib/mesh/mesh-media-transfer.ts",
      "lib/crypto/media-aead.ts",
    ];
    for (const rel of routed) {
      const src = fs.readFileSync(path.join(repoRoot, rel), "utf8");
      expect(src, rel).not.toMatch(/from\s+["']@noble\//);
      expect(src, rel).toMatch(/from\s+["']@\/lib\/crypto\/fast-crypto["']/);
    }

    const nativeAdapter = fs
      .readFileSync(path.join(repoRoot, "lib/crypto/fast-crypto.ts"), "utf8")
      .replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    expect(nativeAdapter).not.toMatch(/install\s*\(\s*\)/);

    const webAdapter = fs.readFileSync(path.join(repoRoot, "lib/crypto/fast-crypto.web.ts"), "utf8");
    expect(webAdapter).not.toContain("react-native-quick-crypto");
  });

  it("matches fixed RFC/NIST test vectors identically on both backends", () => {
    const abc = new TextEncoder().encode("abc");
    const expectedSha = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    const jefeKey = new TextEncoder().encode("Jefe");
    const jefeData = new TextEncoder().encode("what do ya want for nothing?");
    const expectedHmac = "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843";
    const ikm = hexToBytes("0b".repeat(22));
    const salt = hexToBytes("000102030405060708090a0b0c");
    const info = hexToBytes("f0f1f2f3f4f5f6f7f8f9");
    const expectedOkm = "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865";
    const zeroKey = new Uint8Array(32);
    const zeroNonce = new Uint8Array(12);
    const zeroPt = new Uint8Array(16);
    const expectedGcm = "cea7403d4d606b6e074ec5d3baf39d18d0d1c8a799996bf0265b98b5d48ab919";

    for (const [name, backend] of backends) {
      setFastCryptoBackendForTests(backend);
      expect(bytesToHex(fastSha256(abc)), name).toBe(expectedSha);

      const h = createFastSha256();
      h.update(abc.subarray(0, 1));
      h.update(abc.subarray(1, 3));
      expect(bytesToHex(h.digest()), name + "-incremental").toBe(expectedSha);

      expect(bytesToHex(fastHmacSha256(jefeKey, jefeData)), name).toBe(expectedHmac);
      expect(bytesToHex(fastHkdfSha256(ikm, salt, info, 42)), name).toBe(expectedOkm);
      expect(bytesToHex(aes256GcmEncrypt(zeroKey, zeroNonce, zeroPt)), name).toBe(expectedGcm);
    }
  });

  it("produces byte-for-byte identical outputs including sliced views and interoperates cross-backend", () => {
    const raw = new Uint8Array(1024);
    for (let i = 0; i < raw.length; i++) raw[i] = (i * 37 + 13) & 0xff;
    const key = raw.subarray(5, 37);
    const nonce = raw.subarray(40, 52);
    const aad = raw.subarray(60, 91);
    const pt = raw.subarray(100, 777);

    const ctNoble = noble.aes256GcmEncrypt(key, nonce, pt, aad);
    const ctNode = nodeNative.aes256GcmEncrypt(key, nonce, pt, aad);
    expect(ctNode).toEqual(ctNoble);
    expect(nodeNative.aes256GcmDecrypt(key, nonce, ctNoble, aad)).toEqual(pt);
    expect(noble.aes256GcmDecrypt(key, nonce, ctNode, aad)).toEqual(pt);

    const secret = raw.subarray(200, 232);
    const envId = raw.subarray(240, 256);
    setFastCryptoBackendForTests(noble);
    const tagNoble = computeRoutingTag(secret, 1_700_000_000);
    setFastCryptoBackendForTests(nodeNative);
    const tagNode = computeRoutingTag(secret, 1_700_000_000);
    expect(tagNode).toEqual(tagNoble);
    expect(matchesRoutingTag(tagNoble, secret, 1_700_000_000)).toBe(true);

    setFastCryptoBackendForTests(noble);
    const sealedByNoble = sealMeshOuterPayload(secret, envId, tagNoble, 0x03, pt);
    setFastCryptoBackendForTests(nodeNative);
    expect(openMeshOuterPayload(secret, envId, tagNoble, 0x03, sealedByNoble)).toEqual(pt);
    const sealedByNode = sealMeshOuterPayload(secret, envId, tagNode, 0x03, pt);
    setFastCryptoBackendForTests(noble);
    expect(openMeshOuterPayload(secret, envId, tagNode, 0x03, sealedByNode)).toEqual(pt);

    const noncePrefix = raw.subarray(300, 308);
    const mediaArgs = {
      key,
      noncePrefix,
      attachmentId: "att-perf31-parity",
      chunkIndex: 2,
      chunkCount: 5,
      plaintextSize: 5000,
    };
    setFastCryptoBackendForTests(noble);
    const mediaCtNoble = encryptChunk({ ...mediaArgs, plaintext: pt });
    setFastCryptoBackendForTests(nodeNative);
    const mediaCtNode = encryptChunk({ ...mediaArgs, plaintext: pt });
    expect(mediaCtNode).toEqual(mediaCtNoble);
    expect(decryptChunk({ ...mediaArgs, ciphertext: mediaCtNoble })).toEqual(pt);
    setFastCryptoBackendForTests(noble);
    expect(decryptChunk({ ...mediaArgs, ciphertext: mediaCtNode })).toEqual(pt);
  });

  it("streams SHA-256 identically across both backends with small chunk reads", async () => {
    const fileBytes = new Uint8Array(200_000);
    for (let i = 0; i < fileBytes.length; i++) fileBytes[i] = (i * 19 + 7) & 0xff;
    const io = new InMemoryMeshFileIO();
    await io.seedFromGenerator("file://perf31-sample.genc", fileBytes.length, (off, len) => fileBytes.subarray(off, off + len));

    setFastCryptoBackendForTests(noble);
    const nobleHash = await computeStreamedFileSha256Hex(io, "file://perf31-sample.genc", 16_384);
    setFastCryptoBackendForTests(nodeNative);
    const nodeHash = await computeStreamedFileSha256Hex(io, "file://perf31-sample.genc", 16_384);

    expect(nodeHash).toEqual(nobleHash);
    expect(nodeHash.totalBytes).toBe(fileBytes.length);
  });

  it("rejects tampered ciphertext, tag, AAD, nonce, key, and truncated payloads on both backends", () => {
    const key = new Uint8Array(32).fill(0x11);
    const nonce = new Uint8Array(12).fill(0x22);
    const aad = new TextEncoder().encode("aad-ok");
    const pt = new TextEncoder().encode("sensitive mesh payload");

    for (const [name, backend] of backends) {
      setFastCryptoBackendForTests(backend);
      const ct = aes256GcmEncrypt(key, nonce, pt, aad);

      const badCt = ct.slice();
      badCt[0]! ^= 0x01;
      expect(() => aes256GcmDecrypt(key, nonce, badCt, aad), name + "-badCt").toThrow();

      const badTag = ct.slice();
      badTag[badTag.length - 1]! ^= 0x80;
      expect(() => aes256GcmDecrypt(key, nonce, badTag, aad), name + "-badTag").toThrow();

      const badAad = new TextEncoder().encode("aad-no");
      expect(() => aes256GcmDecrypt(key, nonce, ct, badAad), name + "-badAad").toThrow();
      expect(() => aes256GcmDecrypt(key, nonce, ct), name + "-missingAad").toThrow();

      const badNonce = nonce.slice();
      badNonce[0]! ^= 0x01;
      expect(() => aes256GcmDecrypt(key, badNonce, ct, aad), name + "-badNonce").toThrow();

      const badKey = key.slice();
      badKey[0]! ^= 0x01;
      expect(() => aes256GcmDecrypt(badKey, nonce, ct, aad), name + "-badKey").toThrow();

      expect(() => aes256GcmDecrypt(key, nonce, ct.subarray(0, 15), aad), name + "-short").toThrow();

      const mCt = encryptChunk({
        key,
        noncePrefix: nonce.subarray(0, 8),
        attachmentId: "att-1",
        chunkIndex: 0,
        chunkCount: 1,
        plaintextSize: pt.length,
        plaintext: pt,
      });
      const tampered = mCt.slice();
      tampered[tampered.length - 1]! ^= 0x01;
      expect(() =>
        decryptChunk({
          key,
          noncePrefix: nonce.subarray(0, 8),
          attachmentId: "att-1",
          chunkIndex: 0,
          chunkCount: 1,
          plaintextSize: pt.length,
          ciphertext: tampered,
        }),
      ).toThrow(MediaAeadError);
    }
  });

  // The 12 MiB benchmark takes ~7 s on a loaded machine, over vitest's 5 s default, so give it an explicit timeout.
  it("benchmarks 12 MiB AES-256-GCM and SHA-256 (noble vs native-equivalent node:crypto)", () => {
    const size = 12 * 1024 * 1024;
    const payload = new Uint8Array(size);
    for (let i = 0; i < size; i += 4096) payload[i] = i & 0xff;
    const key = new Uint8Array(32).fill(0x42);
    const nonce = new Uint8Array(12).fill(0x24);
    const aad = new Uint8Array(32).fill(0x7a);

    const t0 = performance.now();
    const ctNoble = noble.aes256GcmEncrypt(key, nonce, payload, aad);
    const t1 = performance.now();
    const hNoble = noble.sha256(payload);
    const t2 = performance.now();

    const t3 = performance.now();
    const ctNode = nodeNative.aes256GcmEncrypt(key, nonce, payload, aad);
    const t4 = performance.now();
    const hNode = nodeNative.sha256(payload);
    const t5 = performance.now();

    expect(ctNode).toEqual(ctNoble);
    expect(hNode).toEqual(hNoble);

    const nobleGcmMs = t1 - t0;
    const nodeGcmMs = t4 - t3;
    const nobleShaMs = t2 - t1;
    const nodeShaMs = t5 - t4;
    const gcmX = (nobleGcmMs / Math.max(0.01, nodeGcmMs)).toFixed(1);
    const shaX = (nobleShaMs / Math.max(0.01, nodeShaMs)).toFixed(1);
    console.log(
      "[PERF-31 bench 12MiB] AES-256-GCM: noble=" + nobleGcmMs.toFixed(1) + "ms, node=" + nodeGcmMs.toFixed(1) + "ms (" + gcmX + "x) | SHA-256: noble=" + nobleShaMs.toFixed(1) + "ms, node=" + nodeShaMs.toFixed(1) + "ms (" + shaX + "x)",
    );
  }, 30_000);
});
