/**
 * Phase 2 round 0 dependency fixes stay in place: the lockfile resolves the patched versions,
 * decode-uri-component comes from the vendored CommonJS build of 0.5.1, and the .NET projects pin
 * the patched System.* packages. Reads committed files only.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "../..");
const lock = JSON.parse(readFileSync(path.join(root, "package-lock.json"), "utf8")) as {
  packages: Record<string, { version?: string; resolved?: string; link?: boolean }>;
};

function cmp(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  const pb = b.split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i]! - pb[i]!;
  return 0;
}

/** Every installed copy of `name` (any nesting) with its version. */
function copies(name: string) {
  return Object.entries(lock.packages)
    .filter(([k]) => k === `node_modules/${name}` || k.endsWith(`/node_modules/${name}`))
    .map(([k, v]) => ({ at: k, version: v.version ?? "", link: !!v.link, resolved: v.resolved }));
}

describe("npm: patched versions in package-lock.json", () => {
  it.each([
    ["cross-spawn", "7.1.1"],
    ["ws", "6.2.7"],
    ["ws", "7.5.14"],
    ["ws", "8.23.0"],
  ] as const)("every %s copy of that major is >= %s", (name, min) => {
    const all = copies(name).filter((c) => !c.link);
    expect(all.length).toBeGreaterThan(0);
    const major = min.split(".")[0]!;
    for (const c of all.filter((x) => x.version.split(".")[0] === major)) {
      expect(cmp(c.version, min), `${c.at}@${c.version}`).toBeGreaterThanOrEqual(0);
    }
  });

  it("postcss used by @expo/metro-config is >= 8.5.23", () => {
    for (const c of copies("postcss")) expect(cmp(c.version, "8.5.23"), c.at).toBeGreaterThanOrEqual(0);
  });

  it("decode-uri-component resolves only to the vendored 0.5.1 build", () => {
    const all = copies("decode-uri-component");
    expect(all.length).toBeGreaterThan(0);
    for (const c of all) {
      expect(c.link, c.at).toBe(true);
      expect(c.resolved).toBe("vendor/decode-uri-component");
    }
    const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as {
      overrides: Record<string, unknown>;
    };
    expect(pkg.overrides["decode-uri-component"]).toBe("$decode-uri-component");
  });
});

describe(".NET 11: pruned framework refs and patched transitive pins", () => {
  it("GdotChat.Application targets net11.0 (SDK prunes legacy System.Net.Http / System.Text.RegularExpressions)", () => {
    const csproj = readFileSync(path.join(root, "server/GdotChat.Application/GdotChat.Application.csproj"), "utf8");
    expect(csproj).toContain("<TargetFramework>net11.0</TargetFramework>");
  });

  it("GdotChat.Infrastructure pins Microsoft.Bcl.Cryptography >= 11.0.1 (GHSA-jhxf-6qff-p2jg)", () => {
    const csproj = readFileSync(path.join(root, "server/GdotChat.Infrastructure/GdotChat.Infrastructure.csproj"), "utf8");
    const match = csproj.match(/Include="Microsoft\.Bcl\.Cryptography" Version="([^"]+)"/);
    expect(match).not.toBeNull();
    expect(cmp(match![1]!, "11.0.1")).toBeGreaterThanOrEqual(0);
  });
});
