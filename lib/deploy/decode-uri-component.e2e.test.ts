/**
 * Regression test for the vendored decode-uri-component build: expo-router@58 dropped its
 * query-string dependency, so we test the vendored package directly to verify normal decoding
 * and that the malformed inputs of GHSA-qr28-fpjm-wq7f / GHSA-vcc3-ghjq-m6fr finish quickly.
 */
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "../..");
const fromRoot = createRequire(path.join(root, "package.json"));
const decode = fromRoot("decode-uri-component") as ((s: string) => string) & { default: (s: string) => string };

describe("vendored decode-uri-component", () => {
  it("resolves to the vendored CommonJS build", () => {
    expect(fromRoot.resolve("decode-uri-component")).toContain(path.join("vendor", "decode-uri-component"));
    expect(typeof decode).toBe("function");
    expect(decode.default).toBe(decode);
  });

  it("decodes ordinary and partly malformed input like upstream", () => {
    expect(decode("%D8%A2%D8%B1%DB%8C%D9%86")).toBe("آرین");
    expect(decode("a%20b")).toBe("a b");
    expect(decode("%C3%A5%")).toBe("å%");
    expect(decode("%E0%A4%A")).toBe("%E0%A4%A");
    expect(decode("%FE%FF")).toBe("��");
    expect(() => decode(1 as unknown as string)).toThrow(TypeError);
  });

  it("malformed percent runs stay fast (no quadratic / exponential blow-up)", () => {
    const evil = "%C3".repeat(40_000) + "%";
    const t0 = performance.now();
    const out1 = decode(evil);
    const out2 = decode("%E0%A4".repeat(30_000));
    expect(performance.now() - t0).toBeLessThan(2_000);
    expect(typeof out1).toBe("string");
    expect(typeof out2).toBe("string");
  });
});
