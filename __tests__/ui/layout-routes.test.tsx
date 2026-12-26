import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { extractStackScreenNames } from "@/lib/security/layout-routes-guard";

describe("FEAT-38 dead modal route removed from app navigation", () => {
  const repoRoot = path.resolve(__dirname, "..", "..");
  const layoutSrc = readFileSync(path.join(repoRoot, "app", "_layout.tsx"), "utf8");

  it("does not register modal in RootLayout Stack and app/modal.tsx is deleted", () => {
    expect(existsSync(path.join(repoRoot, "app", "modal.tsx"))).toBe(false);
    expect(extractStackScreenNames(layoutSrc)).not.toContain("modal");
  });

  it("has zero duplicate Stack.Screen entries and zero callers navigating to /modal", () => {
    const names = extractStackScreenNames(layoutSrc);
    expect(new Set(names).size).toBe(names.length);
    for (const file of ["app/(tabs)/chats.tsx", "app/(tabs)/settings.tsx", "app/about.tsx"]) {
      const src = readFileSync(path.join(repoRoot, file), "utf8");
      expect(src).not.toMatch(/["']\/modal["']/);
    }
  });
});
