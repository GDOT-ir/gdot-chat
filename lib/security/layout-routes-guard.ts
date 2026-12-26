import { existsSync } from "node:fs";
import path from "node:path";

/** Dead Expo starter template routes that must never return in app/ or app/_layout.tsx. */
export const BANNED_TEMPLATE_ROUTES: ReadonlySet<string> = new Set([
  "modal",
  "explore",
]);

/** Parse all <Stack.Screen name="..." /> route names from a layout file. */
export function extractStackScreenNames(layoutSource: string): string[] {
  const names: string[] = [];
  const re = /<Stack\.Screen\b[^>]*\bname\s*=\s*["']([^"']+)["']/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(layoutSource)) !== null) {
    names.push(m[1]!);
  }
  return names;
}

export function routeHasFile(routeName: string, appDir: string, fileExists: (p: string) => boolean = existsSync): boolean {
  const candidates = [
    path.join(appDir, `${routeName}.tsx`),
    path.join(appDir, `${routeName}.ts`),
    path.join(appDir, routeName, "index.tsx"),
    path.join(appDir, routeName, "_layout.tsx"),
  ];
  return candidates.some((p) => fileExists(p));
}

export function validateLayoutRoutes(
  layoutSource: string,
  appDir: string,
  fileExists: (p: string) => boolean = existsSync,
): string[] {
  const issues: string[] = [];
  const registered = extractStackScreenNames(layoutSource);
  for (const name of registered) {
    if (BANNED_TEMPLATE_ROUTES.has(name)) {
      issues.push(`Banned dead template route registered in _layout.tsx: "${name}"`);
    }
    if (!routeHasFile(name, appDir, fileExists)) {
      issues.push(`Registered Stack.Screen route has no matching file under app/: "${name}"`);
    }
  }
  for (const banned of BANNED_TEMPLATE_ROUTES) {
    if (routeHasFile(banned, appDir, fileExists)) {
      issues.push(`Banned dead template route file exists under app/: "${banned}"`);
    }
  }
  return issues;
}
