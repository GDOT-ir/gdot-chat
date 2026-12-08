/**
 * E2E through the real dependency chain the app uses (expo-router → query-string →
 * decode-uri-component): normal deep-link queries decode as before, and the malformed inputs of
 * GHSA-qr28-fpjm-wq7f / GHSA-vcc3-ghjq-m6fr finish quickly instead of hanging the JS thread.
 */
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "../..");
const fromRouter = createRequire(require.resolve("expo-router/package.json", { paths: [root] }));
const queryString = fromRouter("query-string") as { parse(q: string): Record<string, unknown> };
const fromQs = createRequire(fromRouter.resolve("query-string"));
const decode = fromQs("decode-uri-component") as ((s: string) => string) & { default: (s: string) => string };

describe("decode-uri-component via expo-router's query-string", () => {
  it("is the vendored CommonJS build", () => {
    expect(fromQs.resolve("decode-uri-component")).toContain(path.join("vendor", "decode-uri-component"));
    expect(typeof decode).toBe("function");
    expect(decode.default).toBe(decode);
  });

  it("decodes ordinary and partly malformed input like upstream", () => {
    const id = crypto.randomUUID();
    expect(queryString.parse(`id=${id}&name=%D8%A2%D8%B1%DB%8C%D9%86&q=a%20b`)).toEqual({ id, name: "آرین", q: "a b" });
    expect(decode("%C3%A5%")).toBe("å%");
    expect(decode("%E0%A4%A")).toBe("%E0%A4%A");
    expect(decode("%FE%FF")).toBe("\uFFFD\uFFFD");
    expect(() => decode(1 as unknown as string)).toThrow(TypeError);
  });

  it("malformed percent runs stay fast (no quadratic / exponential blow-up)", () => {
    const evil = "%C3".repeat(40_000) + "%";
    const t0 = performance.now();
    const out = queryString.parse(`x=${evil}&y=${"%E0%A4".repeat(30_000)}`);
    expect(performance.now() - t0).toBeLessThan(2_000);
    expect(typeof out.x).toBe("string");
  });
});
