import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { resolveApiBaseUrl } from "@/lib/config/api-base-url";

const ORIGINAL_API_URL = process.env.EXPO_PUBLIC_API_URL;

function setProcessApiUrl(value: string | undefined): void {
  if (value === undefined) delete process.env.EXPO_PUBLIC_API_URL;
  else process.env.EXPO_PUBLIC_API_URL = value;
}

afterEach(() => {
  setProcessApiUrl(ORIGINAL_API_URL);
});

describe("resolveApiBaseUrl default env", () => {
  it("reads process.env.EXPO_PUBLIC_API_URL when no env is passed", () => {
    const port = 10000 + Math.floor(Math.random() * 50000);
    setProcessApiUrl(`http://127.0.0.1:${port}/v1/`);
    expect(resolveApiBaseUrl(undefined, null)).toBe(`http://127.0.0.1:${port}/v1`);
  });

  it("reads process.env.EXPO_PUBLIC_API_URL when called with no arguments", () => {
    const port = 10000 + Math.floor(Math.random() * 50000);
    setProcessApiUrl(`https://api-${port}.fixture.test/v1`);
    // extra omitted: falls back to expo-constants extra only if env is empty.
    expect(resolveApiBaseUrl()).toBe(`https://api-${port}.fixture.test/v1`);
  });

  it("throws when process.env.EXPO_PUBLIC_API_URL is unset and no extra is given", () => {
    setProcessApiUrl(undefined);
    const prev = (globalThis as { __DEV__?: boolean }).__DEV__;
    (globalThis as { __DEV__?: boolean }).__DEV__ = false;
    try {
      expect(() => resolveApiBaseUrl(undefined, null)).toThrow(
        /EXPO_PUBLIC_API_URL is not configured/,
      );
    } finally {
      (globalThis as { __DEV__?: boolean }).__DEV__ = prev;
    }
  });

  it("still honours an explicitly injected env over process.env", () => {
    setProcessApiUrl("http://127.0.0.1:1/v1");
    expect(
      resolveApiBaseUrl({ EXPO_PUBLIC_API_URL: "http://injected.fixture.test/v1/" }, null),
    ).toBe("http://injected.fixture.test/v1");
    expect(() => resolveApiBaseUrl({ EXPO_PUBLIC_API_URL: "" }, null)).toThrow(
      /EXPO_PUBLIC_API_URL/,
    );
  });
});

describe("api-base-url.ts bundler-inlining source check", () => {
  const src = readFileSync(path.resolve(__dirname, "api-base-url.ts"), "utf8");
  const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

  it("reads EXPO_PUBLIC_API_URL through a literal process.env member expression", () => {
    expect(code).toMatch(/process\.env\.EXPO_PUBLIC_API_URL/);
  });

  it("does not cast, alias, destructure, or index process.env", () => {
    expect(code).not.toMatch(/process\.env\s+as\b/);
    expect(code).not.toMatch(/process\.env\s*(satisfies|<)/);
    expect(code).not.toMatch(/\}\s*=\s*process\.env/);
    expect(code).not.toMatch(/process\.env\s*\[/);
    expect(code).not.toMatch(/=\s*process\.env\s*[;,)]/);
    expect(code).not.toMatch(/process\.env\s*\?/);
  });
});
