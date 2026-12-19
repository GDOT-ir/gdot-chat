import { afterEach, describe, expect, it, vi } from "vitest";
import {
  base64ToBytes,
  base64UrlToBytes,
  bytesToBase64,
  bytesToBase64Url,
  decodeBase64Pure,
  encodeBase64Pure,
} from "@/lib/crypto/encoding";

const NodeBuffer = globalThis.Buffer;

function randomBytes(n: number, seed = 1): Uint8Array {
  const out = new Uint8Array(n);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < n; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 255;
  }
  return out;
}

function nodeB64(b: Uint8Array): string {
  return NodeBuffer.from(b.buffer, b.byteOffset, b.byteLength).toString(
    "base64",
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Base64 lookup-table helpers", () => {
  it("encodes RFC 4648 vectors (all padding variants)", () => {
    const vectors: [string, string][] = [
      ["", ""],
      ["f", "Zg=="],
      ["fo", "Zm8="],
      ["foo", "Zm9v"],
      ["foob", "Zm9vYg=="],
      ["fooba", "Zm9vYmE="],
      ["foobar", "Zm9vYmFy"],
    ];
    for (const [plain, b64] of vectors) {
      const bytes = new TextEncoder().encode(plain);
      expect(encodeBase64Pure(bytes)).toBe(b64);
      expect(bytesToBase64(bytes)).toBe(b64);
      expect(Array.from(decodeBase64Pure(b64))).toEqual(Array.from(bytes));
      expect(Array.from(base64ToBytes(b64))).toEqual(Array.from(bytes));
    }
  });

  it("matches Node Buffer for lengths 0..64", () => {
    for (let n = 0; n <= 64; n++) {
      const b = randomBytes(n, n + 11);
      expect(encodeBase64Pure(b)).toBe(nodeB64(b));
      expect(Array.from(decodeBase64Pure(nodeB64(b)))).toEqual(Array.from(b));
    }
  });

  it("round-trips all 256 byte values", () => {
    const all = new Uint8Array(256);
    for (let i = 0; i < 256; i++) all[i] = i;
    const b64 = encodeBase64Pure(all);
    expect(b64).toBe(nodeB64(all));
    expect(Array.from(decodeBase64Pure(b64))).toEqual(Array.from(all));
  });

  it("respects subarray views with non-zero byteOffset", () => {
    const full = randomBytes(100, 7);
    const view = full.subarray(7, 42);
    const expected = NodeBuffer.from(Array.from(view)).toString("base64");
    expect(bytesToBase64(view)).toBe(expected);
    expect(encodeBase64Pure(view)).toBe(expected);
    vi.stubGlobal("Buffer", undefined);
    expect(bytesToBase64(view)).toBe(expected);
  });

  it("round-trips a 3 MB payload on the pure-JS (no Buffer) path byte-for-byte", () => {
    const big = randomBytes(3 * 1024 * 1024 + 1, 99);
    const expected = nodeB64(big);
    vi.stubGlobal("Buffer", undefined);
    expect(typeof Buffer).toBe("undefined");
    const b64 = bytesToBase64(big);
    expect(b64).toBe(expected);
    const back = base64ToBytes(b64);
    expect(back.length).toBe(big.length);
    expect(
      NodeBuffer.compare(NodeBuffer.from(back), NodeBuffer.from(big)),
    ).toBe(0);
  });

  it("keeps atob's contract: ignores whitespace, accepts missing padding, throws on invalid", () => {
    expect(Array.from(decodeBase64Pure(" Zm9v\nYmE= "))).toEqual(
      Array.from(new TextEncoder().encode("fooba")),
    );
    expect(Array.from(decodeBase64Pure("Zm8"))).toEqual([102, 111]);
    for (const bad of [
      "Zm9v!",
      "Z",
      "Zm9vY",
      "Zg===",
      "Zg=a",
      "Zm9v-_",
      "Zé==",
    ]) {
      expect(() => base64ToBytes(bad)).toThrow();
      expect(() => atob(bad)).toThrow();
    }
  });

  it("keeps URL-safe helpers working", () => {
    const b = new Uint8Array([251, 255, 191, 0, 1]);
    const url = bytesToBase64Url(b);
    expect(url).not.toMatch(/[+/=]/);
    expect(Array.from(base64UrlToBytes(url))).toEqual(Array.from(b));
  });
});
