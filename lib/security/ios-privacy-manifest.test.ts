/**
 * FEAT-24 regression guard: iOS Privacy Manifest (PrivacyInfo.xcprivacy) coverage.
 *
 * Ensures:
 * 1. app.json defines expo.ios.privacyManifests with NSPrivacyTracking=false, empty
 *    NSPrivacyTrackingDomains, valid Required Reason API entries (including DiskSpace
 *    when JS calls expo-file-system disk-space APIs), and valid collected-data entries.
 * 2. Every local native iOS module (modules/<name>/ios/) that calls an Apple Required
 *    Reason API ships modules/<name>/ios/PrivacyInfo.xcprivacy declaring each used
 *    category with valid Apple reason codes, and bundles it via s.resource_bundles in
 *    its .podspec.
 * 3. Every existing module PrivacyInfo.xcprivacy is valid plist with valid reason codes.
 *
 * Collected-data rationale (app.json):
 * - End-to-end encrypted messages, reactions, history blobs, and .genc attachments are
 *   NOT declared as collected under Apple's App Privacy definition because the server
 *   cannot decrypt or read their contents.
 * - UserID (UserId, Username) and DeviceID (DeviceId, RegistrationId, PushToken,
 *   PushPlatform) are declared as linked to identity, tracking=false, AppFunctionality.
 * - CrashData is declared as NOT linked to identity, tracking=false, AppFunctionality,
 *   because lib/telemetry/crash-reporter.ts supports opt-in (default off) upload of
 *   PII-scrubbed crash reports to a user-configured self-hosted GlitchTip DSN.
 * - Phone numbers are NOT collected (libphonenumber-js is unused in app/server code).
 *
 * Note: docs/tracker/guard-registry.json only tracks SEC-* and PERF-* IDs, so FEAT-24's
 * guard is wired directly into scripts/security-check.mjs (VITEST_SECURITY_SUITES).
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  auditNativePackageUsage,
  collectInstalledNativePackages,
  extractAppDeclaredCategories,
} from "./ios-privacy-scanner";

const REPO_ROOT = path.resolve(__dirname, "../..");

export const REQUIRED_REASON_CATEGORIES = {
  NSPrivacyAccessedAPICategoryUserDefaults: new Set(["CA92.1", "1C8F.1", "C56D.1", "AC6B.1"]),
  NSPrivacyAccessedAPICategoryFileTimestamp: new Set(["DDA9.1", "C617.1", "3B52.1", "0A2A.1"]),
  NSPrivacyAccessedAPICategorySystemBootTime: new Set(["35F9.1", "8FFB.1", "3D61.1"]),
  NSPrivacyAccessedAPICategoryDiskSpace: new Set(["85F4.1", "E174.1", "7D9E.1", "B728.1"]),
  NSPrivacyAccessedAPICategoryActiveKeyboards: new Set(["3EC4.1", "54BD.1"]),
} as const;

export type RequiredReasonCategory = keyof typeof REQUIRED_REASON_CATEGORIES;

export const ALLOWED_COLLECTED_DATA_TYPES = new Set([
  "NSPrivacyCollectedDataTypeUserID",
  "NSPrivacyCollectedDataTypeDeviceID",
  "NSPrivacyCollectedDataTypeCrashData",
  "NSPrivacyCollectedDataTypePerformanceData",
  "NSPrivacyCollectedDataTypeOtherDiagnosticData",
  "NSPrivacyCollectedDataTypeName",
  "NSPrivacyCollectedDataTypeEmailAddress",
  "NSPrivacyCollectedDataTypePhoneNumber",
  "NSPrivacyCollectedDataTypeContacts",
  "NSPrivacyCollectedDataTypeOtherUserContent",
]);

export const ALLOWED_DATA_PURPOSES = new Set([
  "NSPrivacyCollectedDataTypePurposeAppFunctionality",
  "NSPrivacyCollectedDataTypePurposeAnalytics",
  "NSPrivacyCollectedDataTypePurposeProductPersonalization",
  "NSPrivacyCollectedDataTypePurposeDeveloperAdvertising",
  "NSPrivacyCollectedDataTypePurposeThirdPartyAdvertising",
  "NSPrivacyCollectedDataTypePurposeOther",
]);

export const CATEGORY_PATTERNS: Record<RequiredReasonCategory, RegExp[]> = {
  NSPrivacyAccessedAPICategoryUserDefaults: [
    /\b(?:NS)?UserDefaults\b/,
    /\bk?CFPreferences\w*\b/,
  ],
  NSPrivacyAccessedAPICategoryFileTimestamp: [
    /\b(?:NSFile)?(?:Creation|Modification)Date\b/,
    /\b(?:creationDate|modificationDate|contentModificationDate|contentAccessDate|contentModificationDateKey|creationDateKey|fileCreationDate|fileModificationDate)\b/,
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

const JS_DISK_SPACE_RE =
  /\b(?:Paths\.availableDiskSpace|getFreeDiskStorageAsync|getTotalDiskCapacityAsync)\b/;

export interface AccessedApiEntry {
  NSPrivacyAccessedAPIType?: unknown;
  NSPrivacyAccessedAPITypeReasons?: unknown;
}

export interface CollectedDataEntry {
  NSPrivacyCollectedDataType?: unknown;
  NSPrivacyCollectedDataTypeLinked?: unknown;
  NSPrivacyCollectedDataTypeTracking?: unknown;
  NSPrivacyCollectedDataTypePurposes?: unknown;
}

export interface PrivacyManifestObject {
  NSPrivacyTracking?: unknown;
  NSPrivacyTrackingDomains?: unknown;
  NSPrivacyAccessedAPITypes?: unknown;
  NSPrivacyCollectedDataTypes?: unknown;
}

export interface VirtualModuleInput {
  name: string;
  sourceFiles: { file: string; content: string }[];
  privacyPlist?: string | null;
  podspec?: string | null;
}

/** Strips // line comments, /* ... *\/ block comments, and preserves string literals minimally. */
export function stripNativeComments(src: string): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === "/" && next === "/") {
      while (i < src.length && src[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** Minimal recursive-descent parser for Apple XML plist subsets used in PrivacyInfo.xcprivacy. */
export function parsePlistXml(xml: string): PrivacyManifestObject {
  const cleaned = xml
    .replace(/<\?xml[\s\S]*?\?>/g, "")
    .replace(/<!DOCTYPE[^>]*>/g, "")
    .replace(/<!--[\s\S]*?-->/g, "");

  const tokenRe = /<\/?[A-Za-z][A-Za-z0-9]*(?:\s+[^>]*)?\s*\/?>|[^<]+/g;
  const tokens: string[] = [];
  for (const m of cleaned.matchAll(tokenRe)) {
    const raw = m[0];
    if (raw.startsWith("<")) {
      tokens.push(raw.replace(/\s+/g, ""));
    } else {
      const trimmed = raw.trim();
      if (trimmed.length > 0) tokens.push(trimmed);
    }
  }

  let pos = 0;
  const peek = () => tokens[pos];
  const next = () => tokens[pos++];

  function parseValue(): unknown {
    const tok = next();
    if (!tok) throw new Error("Unexpected end of plist XML");
    if (tok === "<true/>") return true;
    if (tok === "<false/>") return false;
    if (tok === "<array/>") return [];
    if (tok === "<dict/>") return {};
    if (tok === "<string/>") return "";
    if (tok === "<string>") {
      let text = "";
      while (peek() !== "</string>") {
        if (pos >= tokens.length) throw new Error("Unterminated <string>");
        text += next();
      }
      next();
      return text;
    }
    if (tok === "<array>") {
      const arr: unknown[] = [];
      while (peek() !== "</array>") {
        if (pos >= tokens.length) throw new Error("Unterminated <array>");
        arr.push(parseValue());
      }
      next();
      return arr;
    }
    if (tok === "<dict>") {
      const obj: Record<string, unknown> = {};
      while (peek() !== "</dict>") {
        const keyOpen = next();
        if (keyOpen !== "<key>") throw new Error(`Expected <key> in <dict>, got ${String(keyOpen)}`);
        const keyName = next();
        if (!keyName || keyName.startsWith("<")) {
          throw new Error(`Invalid <key> text: ${String(keyName)}`);
        }
        const keyClose = next();
        if (keyClose !== "</key>") {
          throw new Error(`Expected </key>, got ${String(keyClose)}`);
        }
        obj[keyName] = parseValue();
      }
      next();
      return obj;
    }
    throw new Error(`Unexpected plist token: ${tok}`);
  }

  const rootOpen = next();
  if (!rootOpen || !/^<plist(?:version=.*)?>$/.test(rootOpen)) {
    throw new Error(`Expected <plist> root, got ${String(rootOpen)}`);
  }
  const value = parseValue();
  const rootClose = next();
  if (rootClose !== "</plist>") {
    throw new Error(`Expected </plist>, got ${String(rootClose)}`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Root plist value must be a <dict>");
  }
  return value as PrivacyManifestObject;
}

export function detectRequiredReasonCategories(source: string): Set<RequiredReasonCategory> {
  const stripped = stripNativeComments(source);
  const found = new Set<RequiredReasonCategory>();
  for (const [cat, patterns] of Object.entries(CATEGORY_PATTERNS) as [
    RequiredReasonCategory,
    RegExp[],
  ][]) {
    if (patterns.some((re) => re.test(stripped))) {
      found.add(cat);
    }
  }
  return found;
}

export function validatePrivacyManifestObject(
  manifest: PrivacyManifestObject,
  label: string,
  options: { requireAccessedApis?: boolean } = {},
): string[] {
  const issues: string[] = [];

  if (manifest.NSPrivacyTracking !== false) {
    issues.push(`${label}: NSPrivacyTracking must be boolean false`);
  }

  if (
    !Array.isArray(manifest.NSPrivacyTrackingDomains) ||
    manifest.NSPrivacyTrackingDomains.length > 0
  ) {
    issues.push(`${label}: NSPrivacyTrackingDomains must be an empty array when tracking is false`);
  }

  const apiTypes = manifest.NSPrivacyAccessedAPITypes;
  if (!Array.isArray(apiTypes)) {
    issues.push(`${label}: NSPrivacyAccessedAPITypes must be an array`);
  } else {
    if (options.requireAccessedApis && apiTypes.length === 0) {
      issues.push(`${label}: NSPrivacyAccessedAPITypes must be non-empty`);
    }
    const seenCats = new Set<string>();
    for (const raw of apiTypes as AccessedApiEntry[]) {
      const cat = raw?.NSPrivacyAccessedAPIType;
      const reasons = raw?.NSPrivacyAccessedAPITypeReasons;
      if (typeof cat !== "string" || !(cat in REQUIRED_REASON_CATEGORIES)) {
        issues.push(`${label}: unknown NSPrivacyAccessedAPIType '${String(cat)}'`);
        continue;
      }
      if (seenCats.has(cat)) {
        issues.push(`${label}: duplicate NSPrivacyAccessedAPIType '${cat}'`);
      }
      seenCats.add(cat);
      const allowed = REQUIRED_REASON_CATEGORIES[cat as RequiredReasonCategory];
      if (!Array.isArray(reasons) || reasons.length === 0) {
        issues.push(`${label}: ${cat} must declare at least one reason code`);
        continue;
      }
      for (const r of reasons) {
        if (typeof r !== "string" || !allowed.has(r)) {
          issues.push(`${label}: invalid reason code '${String(r)}' for ${cat}`);
        }
      }
    }
  }

  const collected = manifest.NSPrivacyCollectedDataTypes;
  if (!Array.isArray(collected)) {
    issues.push(`${label}: NSPrivacyCollectedDataTypes must be an array`);
  } else {
    for (const raw of collected as CollectedDataEntry[]) {
      const dtype = raw?.NSPrivacyCollectedDataType;
      if (typeof dtype !== "string" || !ALLOWED_COLLECTED_DATA_TYPES.has(dtype)) {
        issues.push(`${label}: invalid NSPrivacyCollectedDataType '${String(dtype)}'`);
      }
      if (typeof raw?.NSPrivacyCollectedDataTypeLinked !== "boolean") {
        issues.push(`${label}: ${String(dtype)} Linked must be a boolean`);
      }
      if (raw?.NSPrivacyCollectedDataTypeTracking !== false) {
        issues.push(`${label}: ${String(dtype)} Tracking must be boolean false`);
      }
      const purposes = raw?.NSPrivacyCollectedDataTypePurposes;
      if (!Array.isArray(purposes) || purposes.length === 0) {
        issues.push(`${label}: ${String(dtype)} must declare at least one purpose`);
      } else {
        for (const p of purposes) {
          if (typeof p !== "string" || !ALLOWED_DATA_PURPOSES.has(p)) {
            issues.push(`${label}: invalid purpose '${String(p)}' for ${String(dtype)}`);
          }
        }
      }
    }
  }

  return issues;
}

export function auditLocalModule(mod: VirtualModuleInput): string[] {
  const issues: string[] = [];
  const usedCats = new Set<RequiredReasonCategory>();
  for (const sf of mod.sourceFiles) {
    for (const cat of detectRequiredReasonCategories(sf.content)) {
      usedCats.add(cat);
    }
  }

  const hasPlist = typeof mod.privacyPlist === "string" && mod.privacyPlist.trim().length > 0;
  if (usedCats.size > 0 && !hasPlist) {
    issues.push(
      `modules/${mod.name}: uses Required Reason API(s) [${[...usedCats].join(", ")}] but lacks ios/PrivacyInfo.xcprivacy`,
    );
    return issues;
  }

  if (!hasPlist) return issues;

  let parsed: PrivacyManifestObject;
  try {
    parsed = parsePlistXml(mod.privacyPlist!);
  } catch (err) {
    issues.push(`modules/${mod.name}/ios/PrivacyInfo.xcprivacy: invalid XML plist (${String(err)})`);
    return issues;
  }

  issues.push(
    ...validatePrivacyManifestObject(parsed, `modules/${mod.name}/ios/PrivacyInfo.xcprivacy`),
  );

  const declared = new Set<string>(
    Array.isArray(parsed.NSPrivacyAccessedAPITypes)
      ? (parsed.NSPrivacyAccessedAPITypes as AccessedApiEntry[])
          .map((e) => e?.NSPrivacyAccessedAPIType)
          .filter((v): v is string => typeof v === "string")
      : [],
  );

  for (const cat of usedCats) {
    if (!declared.has(cat)) {
      issues.push(
        `modules/${mod.name}: uses ${cat} but does not declare it in ios/PrivacyInfo.xcprivacy`,
      );
    }
  }

  if (!mod.podspec || !/resource_bundles[\s\S]*?PrivacyInfo\.xcprivacy/.test(mod.podspec)) {
    issues.push(
      `modules/${mod.name}: podspec must bundle PrivacyInfo.xcprivacy via s.resource_bundles`,
    );
  }

  return issues;
}

export function auditAppJsonPrivacyManifest(
  appJson: { expo?: { ios?: { privacyManifests?: PrivacyManifestObject } } },
  jsSources: { file: string; content: string }[],
): string[] {
  const manifest = appJson.expo?.ios?.privacyManifests;
  if (!manifest || typeof manifest !== "object") {
    return ["app.json: missing expo.ios.privacyManifests"];
  }
  const issues = validatePrivacyManifestObject(manifest, "app.json expo.ios.privacyManifests", {
    requireAccessedApis: true,
  });

  const declared = new Set<string>(
    Array.isArray(manifest.NSPrivacyAccessedAPITypes)
      ? (manifest.NSPrivacyAccessedAPITypes as AccessedApiEntry[])
          .map((e) => e?.NSPrivacyAccessedAPIType)
          .filter((v): v is string => typeof v === "string")
      : [],
  );

  const usesDiskSpaceInJs = jsSources.some((f) => JS_DISK_SPACE_RE.test(f.content));
  if (usesDiskSpaceInJs && !declared.has("NSPrivacyAccessedAPICategoryDiskSpace")) {
    issues.push(
      "app.json: JS code uses expo-file-system disk-space APIs but expo.ios.privacyManifests does not declare NSPrivacyAccessedAPICategoryDiskSpace",
    );
  }

  return issues;
}

function collectFilesRecursive(dir: string, exts: string[]): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      out.push(...collectFilesRecursive(full, exts));
    } else if (exts.some((ext) => ent.name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

function loadRepoModules(): VirtualModuleInput[] {
  const modulesDir = path.join(REPO_ROOT, "modules");
  const names = readdirSync(modulesDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();

  const out: VirtualModuleInput[] = [];
  for (const name of names) {
    const iosDir = path.join(modulesDir, name, "ios");
    if (!existsSync(iosDir)) continue;
    const sourcePaths = collectFilesRecursive(iosDir, [".swift", ".m", ".mm", ".h"]);
    const podspecPaths = collectFilesRecursive(iosDir, [".podspec"]);
    const plistPath = path.join(iosDir, "PrivacyInfo.xcprivacy");
    out.push({
      name,
      sourceFiles: sourcePaths.map((p) => ({ file: p, content: readFileSync(p, "utf8") })),
      privacyPlist: existsSync(plistPath) ? readFileSync(plistPath, "utf8") : null,
      podspec: podspecPaths.length > 0 ? readFileSync(podspecPaths[0]!, "utf8") : null,
    });
  }
  return out;
}

function loadAppJsSources(): { file: string; content: string }[] {
  const out: { file: string; content: string }[] = [];
  for (const top of ["app", "lib", "components", "hooks"]) {
    const files = collectFilesRecursive(path.join(REPO_ROOT, top), [".ts", ".tsx"]).filter(
      (f) => !f.endsWith(".test.ts") && !f.endsWith(".test.tsx"),
    );
    for (const f of files) {
      out.push({ file: path.relative(REPO_ROOT, f), content: readFileSync(f, "utf8") });
    }
  }
  return out;
}

const VALID_PLIST_TEMPLATE = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>NSPrivacyTracking</key>
  <false/>
  <key>NSPrivacyTrackingDomains</key>
  <array/>
  <key>NSPrivacyCollectedDataTypes</key>
  <array/>
  <key>NSPrivacyAccessedAPITypes</key>
  <array>
    <dict>
      <key>NSPrivacyAccessedAPIType</key>
      <string>NSPrivacyAccessedAPICategoryUserDefaults</string>
      <key>NSPrivacyAccessedAPITypeReasons</key>
      <array>
        <string>CA92.1</string>
      </array>
    </dict>
  </array>
</dict>
</plist>`;

describe("FEAT-24 regression guard: iOS Privacy Manifests", () => {
  it("app.json defines a valid expo.ios.privacyManifests matching app usage", () => {
    const appJson = JSON.parse(readFileSync(path.join(REPO_ROOT, "app.json"), "utf8"));
    const jsSources = loadAppJsSources();
    expect(auditAppJsonPrivacyManifest(appJson, jsSources)).toEqual([]);
  });

  it("every local native iOS module declares its Required Reason APIs and bundles its manifest", () => {
    const mods = loadRepoModules();
    expect(mods.length).toBeGreaterThan(0);
    const issues = mods.flatMap((m) => auditLocalModule(m));
    expect(issues).toEqual([]);
  });

  it("gdot-background-sync and gdot-hardware-keys ship manifests covering their exact APIs", () => {
    const mods = new Map(loadRepoModules().map((m) => [m.name, m]));
    expect(mods.get("gdot-background-sync")?.privacyPlist).toContain("CA92.1");
    expect(mods.get("gdot-hardware-keys")?.privacyPlist).toContain("CA92.1");
    expect(mods.get("gdot-hardware-keys")?.privacyPlist).toContain("35F9.1");
  });

  it("positive synthetic fixture passes valid module, comment-only mentions, and valid app.json", () => {
    const goodMod: VirtualModuleInput = {
      name: "good-mod",
      sourceFiles: [
        {
          file: "Good.swift",
          content: `
            // mentions statfs() and activeInputModes only in comments
            /* UserDefaults.standard mentioned in block comment */
            let v = UserDefaults.standard.bool(forKey: "k")
          `,
        },
      ],
      privacyPlist: VALID_PLIST_TEMPLATE,
      podspec: "s.resource_bundles = { 'GoodMod_privacy' => ['PrivacyInfo.xcprivacy'] }",
    };
    expect(auditLocalModule(goodMod)).toEqual([]);

    const goodApp = {
      expo: {
        ios: {
          privacyManifests: {
            NSPrivacyTracking: false,
            NSPrivacyTrackingDomains: [],
            NSPrivacyAccessedAPITypes: [
              {
                NSPrivacyAccessedAPIType: "NSPrivacyAccessedAPICategoryDiskSpace",
                NSPrivacyAccessedAPITypeReasons: ["E174.1"],
              },
            ],
            NSPrivacyCollectedDataTypes: [
              {
                NSPrivacyCollectedDataType: "NSPrivacyCollectedDataTypeUserID",
                NSPrivacyCollectedDataTypeLinked: true,
                NSPrivacyCollectedDataTypeTracking: false,
                NSPrivacyCollectedDataTypePurposes: [
                  "NSPrivacyCollectedDataTypePurposeAppFunctionality",
                ],
              },
            ],
          },
        },
      },
    };
    expect(
      auditAppJsonPrivacyManifest(goodApp, [
        { file: "lib/disk.ts", content: "const n = Paths.availableDiskSpace;" },
      ]),
    ).toEqual([]);
  });

  it("negative synthetic fixtures catch missing manifest, missing podspec bundle, undeclared categories, bad reasons, and invalid app.json", () => {
    expect(
      auditLocalModule({
        name: "missing-manifest",
        sourceFiles: [{ file: "A.swift", content: "let _ = mach_continuous_time()" }],
        privacyPlist: null,
        podspec: "",
      }).join("\n"),
    ).toContain("lacks ios/PrivacyInfo.xcprivacy");

    const missingBundleIssues = auditLocalModule({
      name: "missing-bundle",
      sourceFiles: [{ file: "B.swift", content: "let _ = UserDefaults.standard" }],
      privacyPlist: VALID_PLIST_TEMPLATE,
      podspec: "s.source_files = '**/*.swift'",
    });
    expect(missingBundleIssues.join("\n")).toContain("s.resource_bundles");

    const undeclaredCatIssues = auditLocalModule({
      name: "missing-cat",
      sourceFiles: [
        {
          file: "C.swift",
          content: `
            let _ = UserDefaults.standard
            let _ = ProcessInfo.processInfo.systemUptime
            let _ = FileManager.default.attributesOfItem(atPath: "/tmp")
            var st = statfs(); _ = statfs("/", &st)
            let _ = UITextInputMode.activeInputModes
          `,
        },
      ],
      privacyPlist: VALID_PLIST_TEMPLATE,
      podspec: "s.resource_bundles = { 'C_privacy' => ['PrivacyInfo.xcprivacy'] }",
    }).join("\n");
    expect(undeclaredCatIssues).toContain("NSPrivacyAccessedAPICategorySystemBootTime");
    expect(undeclaredCatIssues).toContain("NSPrivacyAccessedAPICategoryFileTimestamp");
    expect(undeclaredCatIssues).toContain("NSPrivacyAccessedAPICategoryDiskSpace");
    expect(undeclaredCatIssues).toContain("NSPrivacyAccessedAPICategoryActiveKeyboards");

    const badReasonPlist = VALID_PLIST_TEMPLATE.replace("CA92.1", "FAKE.9");
    expect(
      auditLocalModule({
        name: "bad-reason",
        sourceFiles: [{ file: "D.swift", content: "let _ = UserDefaults.standard" }],
        privacyPlist: badReasonPlist,
        podspec: "s.resource_bundles = { 'D_privacy' => ['PrivacyInfo.xcprivacy'] }",
      }).join("\n"),
    ).toContain("invalid reason code 'FAKE.9'");

    expect(auditAppJsonPrivacyManifest({}, []).join("\n")).toContain(
      "missing expo.ios.privacyManifests",
    );

    const badAppIssues = auditAppJsonPrivacyManifest(
      {
        expo: {
          ios: {
            privacyManifests: {
              NSPrivacyTracking: true,
              NSPrivacyTrackingDomains: ["tracker.example"],
              NSPrivacyAccessedAPITypes: [
                {
                  NSPrivacyAccessedAPIType: "NSPrivacyAccessedAPICategoryUserDefaults",
                  NSPrivacyAccessedAPITypeReasons: ["CA92.1"],
                },
              ],
              NSPrivacyCollectedDataTypes: [
                {
                  NSPrivacyCollectedDataType: "NSPrivacyCollectedDataTypeUserID",
                  NSPrivacyCollectedDataTypeLinked: true,
                  NSPrivacyCollectedDataTypeTracking: true,
                  NSPrivacyCollectedDataTypePurposes: ["BadPurpose"],
                },
              ],
            },
          },
        },
      },
      [{ file: "lib/free.ts", content: "Paths.availableDiskSpace" }],
    ).join("\n");
    expect(badAppIssues).toContain("NSPrivacyTracking must be boolean false");
    expect(badAppIssues).toContain("NSPrivacyTrackingDomains must be an empty array");
    expect(badAppIssues).toContain("Tracking must be boolean false");
    expect(badAppIssues).toContain("invalid purpose 'BadPurpose'");
    expect(badAppIssues).toContain("does not declare NSPrivacyAccessedAPICategoryDiskSpace");
  });
});

describe("FEAT-31: app-level declarations cover third-party iOS Required Reason APIs", () => {
  it("app.json declares DiskSpace, FileTimestamp (C617.1, 3B52.1), and UserDefaults (CA92.1, 1C8F.1) without duplicates", () => {
    const appJson = JSON.parse(readFileSync(path.join(REPO_ROOT, "app.json"), "utf8")) as {
      expo: {
        ios: {
          privacyManifests: {
            NSPrivacyAccessedAPITypes: {
              NSPrivacyAccessedAPIType: string;
              NSPrivacyAccessedAPITypeReasons: string[];
            }[];
          };
        };
      };
    };
    const entries = appJson.expo.ios.privacyManifests.NSPrivacyAccessedAPITypes;
    const types = entries.map((e) => e.NSPrivacyAccessedAPIType);
    expect(new Set(types).size).toBe(types.length);
    const byType = new Map(entries.map((e) => [e.NSPrivacyAccessedAPIType, e.NSPrivacyAccessedAPITypeReasons]));
    expect(byType.get("NSPrivacyAccessedAPICategoryDiskSpace")).toEqual(expect.arrayContaining(["E174.1"]));
    expect(byType.get("NSPrivacyAccessedAPICategoryFileTimestamp")).toEqual(
      expect.arrayContaining(["C617.1", "3B52.1"]),
    );
    expect(byType.get("NSPrivacyAccessedAPICategoryUserDefaults")).toEqual(
      expect.arrayContaining(["CA92.1", "1C8F.1"]),
    );
  });

  it("no installed native package (node_modules or local modules/) uses an undeclared Required Reason API", () => {
    const appJson = JSON.parse(readFileSync(path.join(REPO_ROOT, "app.json"), "utf8")) as Parameters<
      typeof extractAppDeclaredCategories
    >[0];
    const pkgs = collectInstalledNativePackages(REPO_ROOT);
    expect(pkgs.length).toBeGreaterThan(0);
    expect(auditNativePackageUsage(pkgs, extractAppDeclaredCategories(appJson))).toEqual([]);
  });

  it("scanner unit fixtures flag undeclared usage and respect manifests, app-level declarations, allowlists, and comments", () => {
    const synthetic = [
      {
        name: "pkg-missing",
        sourceFiles: [{ file: "ios/Foo.swift", content: "let _ = url.resourceValues(forKeys: [.contentModificationDateKey])" }],
        privacyManifestTexts: [],
      },
      {
        name: "pkg-comment-only",
        sourceFiles: [{ file: "ios/Bar.swift", content: "// UserDefaults.standard\n/* statfs() */" }],
        privacyManifestTexts: [],
      },
      {
        name: "pkg-self-declared",
        sourceFiles: [{ file: "ios/Baz.swift", content: "let _ = ProcessInfo.processInfo.systemUptime" }],
        privacyManifestTexts: ["<string>NSPrivacyAccessedAPICategorySystemBootTime</string>"],
      },
    ];
    expect(auditNativePackageUsage(synthetic, new Set())).toEqual([
      {
        pkg: "pkg-missing",
        category: "NSPrivacyAccessedAPICategoryFileTimestamp",
        files: ["ios/Foo.swift"],
      },
    ]);
    expect(
      auditNativePackageUsage(synthetic, new Set(["NSPrivacyAccessedAPICategoryFileTimestamp"])),
    ).toEqual([]);
    expect(
      auditNativePackageUsage(synthetic, new Set(), {
        "pkg-missing::NSPrivacyAccessedAPICategoryFileTimestamp": "reviewed false positive",
      }),
    ).toEqual([]);
  });
});
