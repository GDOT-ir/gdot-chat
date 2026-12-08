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

describe(".NET: patched System.* packages pinned", () => {
  it("GdotChat.Application pins System.Net.Http 4.3.4 and System.Text.RegularExpressions 4.3.1", () => {
    const csproj = readFileSync(path.join(root, "server/GdotChat.Application/GdotChat.Application.csproj"), "utf8");
    expect(csproj).toMatch(/Include="System\.Net\.Http" Version="4\.3\.4"/);
    expect(csproj).toMatch(/Include="System\.Text\.RegularExpressions" Version="4\.3\.1"/);
  });
});
