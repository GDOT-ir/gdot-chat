#!/usr/bin/env node
// Generates lib/legal/licenses.json from package.json production dependencies
// and native third-party declarations in modules/gdot-libsignal.
// Usage:
//   node scripts/generate-licenses.mjs          # write lib/legal/licenses.json
//   node scripts/generate-licenses.mjs --check  # exit non-zero if stale

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_REPO_ROOT = path.resolve(__dirname, "..");
const OUTPUT_REL = path.join("lib", "legal", "licenses.json");

function normalizeLicense(pkg) {
  if (typeof pkg.license === "string" && pkg.license.trim()) return pkg.license.trim();
  if (pkg.license && typeof pkg.license === "object" && typeof pkg.license.type === "string") {
    return pkg.license.type.trim();
  }
  if (Array.isArray(pkg.licenses) && pkg.licenses.length > 0) {
    return pkg.licenses
      .map((l) => (typeof l === "string" ? l : l?.type))
      .filter(Boolean)
      .join(" OR ");
  }
  return "UNLICENSED / FIRST-PARTY";
}

function parseLibsignalAndroidEntries(repoRoot) {
  const gradlePath = path.join(repoRoot, "modules", "gdot-libsignal", "android", "build.gradle");
  if (!existsSync(gradlePath)) return [];
  const src = readFileSync(gradlePath, "utf8");
  const out = [];
  const re = /'(libsignal-(?:android|client)-([0-9][0-9A-Za-z.-]*)\.(?:aar|jar))'/g;
  const seen = new Set();
  let m;
  while ((m = re.exec(src)) !== null) {
    const artifact = m[1].startsWith("libsignal-android-")
      ? "org.signal:libsignal-android"
      : "org.signal:libsignal-client";
    const version = m[2];
    const key = artifact + "@" + version;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      name: artifact,
      version,
      license: "AGPL-3.0-only",
      source: "native",
      notice: "Copyleft (AGPL-3.0-only). Upstream Signal library used via modules/gdot-libsignal (Android Gradle dependency).",
    });
  }
  return out;
}

function parseLibsignalIosEntry(repoRoot) {
  const podspecPath = path.join(repoRoot, "modules", "gdot-libsignal", "ios", "GdotLibSignal.podspec");
  if (!existsSync(podspecPath)) return [];
  const src = readFileSync(podspecPath, "utf8");
  const verMatch = /s\.version\s*=\s*'([^']+)'/.exec(src);
  const licMatch = /s\.license\s*=\s*'([^']+)'/.exec(src);
  if (!licMatch) return [];
  return [
    {
      name: "GdotLibSignal (iOS podspec)",
      version: verMatch ? verMatch[1] : "1.0.0",
      license: licMatch[1],
      source: "native",
      notice: "Copyleft (AGPL-3.0-only). Native iOS Swift binding wrapping libsignal.",
    },
  ];
}

function parseBundledFonts(repoRoot) {
  const fontPath = path.join(repoRoot, "assets", "fonts", "Vazirmatn-Regular.ttf");
  if (!existsSync(fontPath)) return [];
  return [
    {
      name: "Vazirmatn (Persian UI font)",
      version: "33.0.3",
      license: "OFL-1.1",
      source: "asset",
      notice: "SIL Open Font License 1.1 — bundled in assets/fonts/ (Vazirmatn-OFL.txt).",
    },
  ];
}

export function buildLicenseEntries(repoRoot = DEFAULT_REPO_ROOT) {
  const pkgPath = path.join(repoRoot, "package.json");
  const rootPkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  const deps = rootPkg.dependencies ?? {};
  const entries = [];

  for (const [depName, spec] of Object.entries(deps)) {
    const depPkgPath = path.join(repoRoot, "node_modules", depName, "package.json");
    if (existsSync(depPkgPath)) {
      const depPkg = JSON.parse(readFileSync(depPkgPath, "utf8"));
      const license = normalizeLicense(depPkg);
      const isLocalFile = typeof spec === "string" && spec.startsWith("file:");
      const entry = {
        name: depName,
        version: typeof depPkg.version === "string" ? depPkg.version : String(spec),
        license: isLocalFile && license === "UNLICENSED / FIRST-PARTY" ? "First-party module" : license,
        source: "npm",
      };
      if (license === "Apache-2.0") {
        entry.notice = "Apache License 2.0 — attribution and LICENSE text included in package distribution.";
      } else if (/AGPL|GPL/i.test(license)) {
        entry.notice = "Copyleft (" + license + ") — review source/attribution obligations before distribution.";
      }
      entries.push(entry);
    } else {
      entries.push({
        name: depName,
        version: String(spec),
        license: "MISSING",
        source: "npm",
      });
    }
  }

  entries.push(...parseLibsignalAndroidEntries(repoRoot));
  entries.push(...parseLibsignalIosEntry(repoRoot));
  entries.push(...parseBundledFonts(repoRoot));

  entries.sort((a, b) => a.name.localeCompare(b.name) || a.source.localeCompare(b.source));
  return entries;
}

export function serializeLicenses(entries) {
  return JSON.stringify({ schemaVersion: 1, entries }, null, 2) + "\n";
}

function main() {
  const checkOnly = process.argv.includes("--check");
  const outPath = path.join(DEFAULT_REPO_ROOT, OUTPUT_REL);
  const expected = serializeLicenses(buildLicenseEntries(DEFAULT_REPO_ROOT));
  if (checkOnly) {
    if (!existsSync(outPath)) {
      console.error("Missing " + OUTPUT_REL + ". Run: node scripts/generate-licenses.mjs");
      process.exit(1);
    }
    const actual = readFileSync(outPath, "utf8");
    if (actual !== expected) {
      console.error(OUTPUT_REL + " is stale. Run: node scripts/generate-licenses.mjs");
      process.exit(1);
    }
    console.log(OUTPUT_REL + " is up to date.");
    return;
  }
  writeFileSync(outPath, expected, "utf8");
  const count = JSON.parse(expected).entries.length;
  console.log("Wrote " + count + " entries to " + OUTPUT_REL + ".");
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main();
}
