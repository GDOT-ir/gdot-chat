/**
 * FEAT-42 guard: prevents the 9 removed dead starter/superseded files and the old
 * production location of simulated-mesh-transport.ts from returning, and prevents
 * production code from importing the test-only simulated mesh transport.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(__dirname, "../..");

const REMOVED_PATHS = [
  "components/external-link.tsx",
  "components/haptic-tab.tsx",
  "components/hello-wave.tsx",
  "components/parallax-scroll-view.tsx",
  "components/ui/collapsible.tsx",
  "components/profile-action-card.tsx",
  "hooks/use-app-lock.ts",
  "hooks/use-chats.ts",
  "hooks/use-messages.ts",
  "lib/mesh/simulated-mesh-transport.ts",
];

const PROD_ROOTS = ["app", "components", "hooks", "lib", "stores"];

function walkTsFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTsFiles(full, out);
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe("FEAT-42 dead starter files guard", () => {
  it("none of the removed dead files or old mesh simulator path exist", () => {
    const present = REMOVED_PATHS.filter((rel) =>
      fs.existsSync(path.join(REPO_ROOT, rel)),
    );
    expect(present).toEqual([]);
  });

  it("simulated-mesh-transport lives only under lib/test and has zero production importers", () => {
    expect(
      fs.existsSync(path.join(REPO_ROOT, "lib/test/simulated-mesh-transport.ts")),
    ).toBe(true);
    const offenders: string[] = [];
    for (const root of PROD_ROOTS) {
      for (const file of walkTsFiles(path.join(REPO_ROOT, root))) {
        const rel = path.relative(REPO_ROOT, file).split(path.sep).join("/");
        if (rel.startsWith("lib/test/")) continue;
        if (/\.test\.(ts|tsx)$/.test(rel)) continue;
        const src = fs.readFileSync(file, "utf8");
        if (src.includes("simulated-mesh-transport")) {
          offenders.push(rel);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});

