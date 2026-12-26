/**
 * FEAT-31: Scans installed native iOS packages (node_modules and local modules/)
 * for Apple Required Reason API usage and verifies each used category is declared
 * either in the package's own PrivacyInfo.xcprivacy or at app level in app.json.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

export type RequiredReasonCategoryName =
  | "NSPrivacyAccessedAPICategoryUserDefaults"
  | "NSPrivacyAccessedAPICategoryFileTimestamp"
  | "NSPrivacyAccessedAPICategorySystemBootTime"
  | "NSPrivacyAccessedAPICategoryDiskSpace"
  | "NSPrivacyAccessedAPICategoryActiveKeyboards";

export const SCANNER_CATEGORY_PATTERNS: Record<RequiredReasonCategoryName, RegExp[]> = {
  NSPrivacyAccessedAPICategoryUserDefaults: [
    /\b(?:NS)?UserDefaults\b/,
    /\bk?CFPreferences\w*\b/,
  ],
  NSPrivacyAccessedAPICategoryFileTimestamp: [
    /\b(?:NSFile)?(?:Creation|Modification)Date\b/,
    /\b(?:creationDate|modificationDate|contentModificationDate|contentAccessDate|contentModificationDateKey|contentAccessDateKey|creationDateKey|fileCreationDate|fileModificationDate)\b/,
    /\battributesOfItem\s*\(/,
    /\b(?:f?getattrlist|getattrlistbulk)\s*\(/,
    /(?<![.\w])(?:l|f)?stat\s*\(/,
  ],
  NSPrivacyAccessedAPICategorySystemBootTime: [
    /\bsystemUptime\b/,
    /\bmach_(?:absolute|continuous)_time\s*\(/,
    /\bCLOCK_UPTIME_RAW\b/,
    /\bKERN_BOOTTIME\b/,
    /kern\.boottime/,
  ],
  NSPrivacyAccessedAPICategoryDiskSpace: [
    /\bvolumeAvailableCapacity\w*\b/,
    /\bNSFileSystem(?:Free)?Size\b/,
    /\battributesOfFileSystem\s*\(/,
    /(?<![.\w])f?statfs\s*\(/,
  ],
  NSPrivacyAccessedAPICategoryActiveKeyboards: [/\bactiveInputModes\b/],
};

/**
 * Reviewed allowlist for false positives or dev-only packages excluded from release builds.
 * Key format: `<pkgName>::<category>`.
 */
export const REQUIRED_REASON_ALLOWLIST: Record<string, string> = {};

const SKIP_DIRS = new Set(["Tests", "Test", "__tests__", "node_modules", "Example", "example"]);

function stripComments(src: string): string {
  return src.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
}

function walkIosFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkIosFiles(full, out);
    } else if (/\.(swift|m|mm)$/.test(entry.name) || entry.name === "PrivacyInfo.xcprivacy") {
      out.push(full);
    }
  }
  return out;
}

function listPackages(baseDir: string): { name: string; dir: string }[] {
  if (!existsSync(baseDir)) return [];
  const pkgs: { name: string; dir: string }[] = [];
  for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const full = path.join(baseDir, entry.name);
    if (entry.name.startsWith("@") && entry.isDirectory()) {
      for (const sub of readdirSync(full, { withFileTypes: true })) {
        if (sub.isDirectory()) pkgs.push({ name: entry.name + "/" + sub.name, dir: path.join(full, sub.name) });
      }
    } else if (entry.isDirectory()) {
      pkgs.push({ name: entry.name, dir: full });
    }
  }
  return pkgs;
}

export interface NativePackageInput {
  name: string;
  sourceFiles: { file: string; content: string }[];
  privacyManifestTexts: string[];
}

export interface NativePackageScanFinding {
  pkg: string;
  category: RequiredReasonCategoryName;
  files: string[];
}

export function auditNativePackageUsage(
  pkgs: NativePackageInput[],
  appDeclaredCategories: Set<string>,
  allowlist: Record<string, string> = REQUIRED_REASON_ALLOWLIST,
): NativePackageScanFinding[] {
  const findings: NativePackageScanFinding[] = [];
  for (const pkg of pkgs) {
    const manifestJoined = pkg.privacyManifestTexts.join("\n");
    for (const [cat, patterns] of Object.entries(SCANNER_CATEGORY_PATTERNS) as [
      RequiredReasonCategoryName,
      RegExp[],
    ][]) {
      const files = pkg.sourceFiles
        .filter((f) => {
          const clean = stripComments(f.content);
          return patterns.some((re) => re.test(clean));
        })
        .map((f) => f.file);
      if (files.length === 0) continue;
      if (manifestJoined.includes(cat)) continue;
      if (appDeclaredCategories.has(cat)) continue;
      if (allowlist[pkg.name + "::" + cat]) continue;
      findings.push({ pkg: pkg.name, category: cat, files });
    }
  }
  return findings;
}

export function collectInstalledNativePackages(repoRoot: string): NativePackageInput[] {
  const collected: NativePackageInput[] = [];
  for (const base of ["node_modules", "modules"]) {
    for (const pkg of listPackages(path.join(repoRoot, base))) {
      const iosDir = path.join(pkg.dir, "ios");
      if (!existsSync(iosDir)) continue;
      const files = walkIosFiles(iosDir);
      const sourceFiles = files
        .filter((f) => /\.(swift|m|mm)$/.test(f))
        .map((f) => ({
          file: path.relative(pkg.dir, f),
          content: readFileSync(f, "utf8"),
        }));
      const privacyManifestTexts = files
        .filter((f) => f.endsWith("PrivacyInfo.xcprivacy"))
        .map((f) => readFileSync(f, "utf8"));
      if (sourceFiles.length > 0 || privacyManifestTexts.length > 0) {
        collected.push({ name: pkg.name, sourceFiles, privacyManifestTexts });
      }
    }
  }
  return collected;
}

export function extractAppDeclaredCategories(appJson: {
  expo?: { ios?: { privacyManifests?: { NSPrivacyAccessedAPITypes?: { NSPrivacyAccessedAPIType?: string }[] } } };
}): Set<string> {
  const entries = appJson.expo?.ios?.privacyManifests?.NSPrivacyAccessedAPITypes ?? [];
  return new Set(
    entries
      .map((e) => e?.NSPrivacyAccessedAPIType)
      .filter((t): t is string => typeof t === "string"),
  );
}
