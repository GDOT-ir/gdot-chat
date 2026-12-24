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

describe("SEC-23: transitive npm audit fixes stay in place", () => {
  const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as {
    dependencies: Record<string, string>;
    overrides: Record<string, unknown>;
  };

  it("keeps the SEC-23 overrides and the existing overrides", () => {
    expect(pkg.overrides["decode-uri-component"]).toBe("$decode-uri-component");
    expect(pkg.overrides["@expo/metro-config"]).toEqual({ postcss: "^8.5.34" });
    for (const key of [
      "terser",
      "uuid",
      "semver@6",
      "semver@7",
      "zod",
      "test-exclude@7",
      "minimatch@^10.2.6",
      "minimatch@^10.2.2",
      "glob@^13.0.6",
      "parse5",
      "domutils",
      "css-what",
    ]) {
      expect(pkg.overrides[key], `overrides[${key}]`).toBeDefined();
    }
    expect(pkg.overrides["zod"]).toBe("$zod");
    expect(pkg.dependencies["zod"]).toBe("^4.6.6");
  });

  it.each([
    ["terser", "5.51.3"],
    ["uuid", "13.0.1"],
    ["zod", "4.6.6"],
    ["parse5", "8.1.1"],
    ["domutils", "4.1.0"],
    ["css-what", "8.1.0"],
  ] as const)("every %s copy is >= %s", (name, min) => {
    const all = copies(name).filter((c) => !c.link);
    expect(all.length).toBeGreaterThan(0);
    for (const c of all) expect(cmp(c.version, min), `${c.at}@${c.version}`).toBeGreaterThanOrEqual(0);
  });

  it("every semver 6.x copy is >= 6.3.2 and every semver 7.x copy is >= 7.8.6", () => {
    const all = copies("semver").filter((c) => !c.link);
    expect(all.length).toBeGreaterThan(0);
    for (const c of all) {
      const major = c.version.split(".")[0];
      if (major === "6") expect(cmp(c.version, "6.3.2"), `${c.at}@${c.version}`).toBeGreaterThanOrEqual(0);
      if (major === "7") expect(cmp(c.version, "7.8.6"), `${c.at}@${c.version}`).toBeGreaterThanOrEqual(0);
    }
  });

  it("no minimatch 9.x or 10.x copy remains (patched line is >= 11.0.8)", () => {
    const stale = copies("minimatch").filter((c) => ["9", "10"].includes(c.version.split(".")[0]!));
    expect(stale.map((c) => `${c.at}@${c.version}`)).toEqual([]);
    for (const c of copies("minimatch").filter((c) => c.version.split(".")[0] === "11")) {
      expect(cmp(c.version, "11.0.8"), `${c.at}@${c.version}`).toBeGreaterThanOrEqual(0);
    }
  });
});

describe("FEAT-23: Metro can resolve the Node `buffer` module for native expo export", () => {
  const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as {
    dependencies: Record<string, string>;
  };

  it("declares buffer as a direct runtime dependency", () => {
    expect(pkg.dependencies["buffer"], "dependencies.buffer").toBeDefined();
    const range = pkg.dependencies["buffer"]!.replace(/^[~^]/, "");
    expect(cmp(range, "6.0.3")).toBeGreaterThanOrEqual(0);
  });

  it("lockfile pins buffer at the root node_modules/buffer with no nested copies", () => {
    const all = copies("buffer");
    expect(all.map((c) => c.at)).toContain("node_modules/buffer");
    const rootCopy = all.find((c) => c.at === "node_modules/buffer")!;
    expect(rootCopy.link).toBe(false);
    expect(cmp(rootCopy.version, "6.0.3")).toBeGreaterThanOrEqual(0);
  });

  it("buffer is installed at the project root so Metro resolves require('buffer') from safe-buffer", () => {
    const installed = JSON.parse(
      readFileSync(path.join(root, "node_modules/buffer/package.json"), "utf8"),
    ) as { version: string };
    expect(cmp(installed.version, "6.0.3")).toBeGreaterThanOrEqual(0);
  });
});
