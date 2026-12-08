/**
 * Step 11 version gate: the header the app sends (CLIENT_VERSION) must be the version the store
 * build carries (package.json / app.json), and never below the server's default minimum, or a
 * fresh release would lock itself out with 426.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { CLIENT_VERSION } from "./config";

const root = join(__dirname, "..");
const json = (f: string) => JSON.parse(readFileSync(join(root, f), "utf8"));
const parse = (v: string) => v.split(".").map((n) => Number.parseInt(n, 10));
const cmp = (a: string, b: string) => {
  const [x, y] = [parse(a), parse(b)];
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
};

describe("CLIENT_VERSION", () => {
  it("matches package.json and app.json", () => {
    expect(CLIENT_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    expect(json("package.json").version).toBe(CLIENT_VERSION);
    expect(json("app.json").expo.version).toBe(CLIENT_VERSION);
  });

  it("is not below the server's default Client:MinVersion", () => {
    const src = readFileSync(join(root, "server/GdotChat.Api/Middleware/ClientVersionGateMiddleware.cs"), "utf8");
    const min = /DefaultMinVersion\s*=\s*"([^"]+)"/.exec(src)?.[1];
    expect(min).toBeTruthy();
    expect(cmp(CLIENT_VERSION, min!)).toBeGreaterThanOrEqual(0);
  });
});
