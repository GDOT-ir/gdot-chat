import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(__dirname, "../..");
const PROD_DIRS = ["app", "components", "constants", "hooks", "lib", "modules", "plugins", "stores"];
const SOURCE_EXTS = new Set([".ts", ".tsx", ".js", ".jsx"]);

const ALLOWED_NODE_LIBSIGNAL_FILES = new Set([
  path.join("lib", "crypto", "providers", "node-libsignal-provider.ts"),
]);

function walkProdFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (
        entry.name === "node_modules" ||
        entry.name === "build" ||
        entry.name === "dist" ||
        entry.name === ".gradle" ||
        entry.name === "__tests__" ||
        full.endsWith(path.join("lib", "test"))
      ) {
        continue;
      }
      walkProdFiles(full, out);
    } else if (entry.isFile()) {
      if (!SOURCE_EXTS.has(path.extname(entry.name))) continue;
      if (entry.name.includes(".test.") || entry.name.endsWith(".server-e2e.test.ts")) continue;
      out.push(full);
    }
  }
  return out;
}

describe("Round 7 static guard: no legacy TypeScript Signal library in production", () => {
  it("contains zero imports of @privacyresearch/libsignal-protocol-typescript in production code", () => {
    const violations: string[] = [];
    const importRe = /(?:from\s+["']|require\(\s*["']|import\(\s*["'])@privacyresearch\/libsignal-protocol-typescript/;

    for (const dir of PROD_DIRS) {
      for (const file of walkProdFiles(path.join(REPO_ROOT, dir))) {
        const src = fs.readFileSync(file, "utf8");
        if (importRe.test(src)) {
          violations.push(path.relative(REPO_ROOT, file));
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("restricts @signalapp/libsignal-client imports strictly to the Node-only test provider", () => {
    const violations: string[] = [];
    const importRe = /(?:from\s+["']|require\(\s*["']|import\(\s*["'])@signalapp\/libsignal-client/;

    for (const dir of PROD_DIRS) {
      for (const file of walkProdFiles(path.join(REPO_ROOT, dir))) {
        const rel = path.relative(REPO_ROOT, file);
        if (ALLOWED_NODE_LIBSIGNAL_FILES.has(rel)) continue;
        const src = fs.readFileSync(file, "utf8");
        if (importRe.test(src)) {
          violations.push(rel);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("keeps both legacy TS Signal and Node libsignal out of production dependencies in package.json", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
    const deps = pkg.dependencies ?? {};
    expect(deps["@privacyresearch/libsignal-protocol-typescript"]).toBeUndefined();
    expect(deps["@signalapp/libsignal-client"]).toBeUndefined();
  });
});
