import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { extractStackScreenNames, validateLayoutRoutes } from "./layout-routes-guard";

const REPO_ROOT = path.resolve(__dirname, "..", "..");

describe("FEAT-38 layout route guard (no dead modal/template routes)", () => {
  it("every Stack.Screen in app/_layout.tsx has a matching file and no banned template route exists", () => {
    const layoutPath = path.join(REPO_ROOT, "app", "_layout.tsx");
    const appDir = path.join(REPO_ROOT, "app");
    const layoutSource = readFileSync(layoutPath, "utf8");
    const routes = extractStackScreenNames(layoutSource);
    expect(routes.length).toBeGreaterThan(0);
    expect(routes).not.toContain("modal");
    expect(validateLayoutRoutes(layoutSource, appDir)).toEqual([]);
  });

  it("catches missing files, re-added modal registration, and stray template files", () => {
    const fakeExists = (p: string) => p.endsWith("app/home.tsx") || p.endsWith("app/modal.tsx");
    const fakeLayout = `
      <Stack>
        <Stack.Screen name="home" />
        <Stack.Screen name="ghost-route" />
        <Stack.Screen name="modal" options={{ presentation: "modal" }} />
      </Stack>
    `;
    const issues = validateLayoutRoutes(fakeLayout, "app", fakeExists);
    expect(issues).toContain('Banned dead template route registered in _layout.tsx: "modal"');
    expect(issues).toContain('Registered Stack.Screen route has no matching file under app/: "ghost-route"');
    expect(issues).toContain('Banned dead template route file exists under app/: "modal"');
  });
});
