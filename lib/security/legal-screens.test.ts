/**
 * FEAT-25 regression guard: ensures the About & Legal screen, bundled policy/terms,
 * manifest-to-policy coverage, open-source licenses freshness, and sign-up consent
 * cannot silently drift or disappear.
 *
 * Note: docs/tracker/guard-registry.json only tracks SEC-* and PERF-* IDs
 * (enforced by tracker-guard-field.test.ts), so FEAT-25 is guarded directly here
 * and wired into npm run security:check.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { PRIVACY_POLICY, SUPPORT_CONTACT, TERMS_OF_USE, resolveSupportUrl } from "@/lib/legal";
import type { LegalDocument } from "@/lib/legal";
import { buildLicenseEntries, serializeLicenses } from "../../scripts/generate-licenses.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..", "..");

const PRIVACY_DATA_TYPE_TO_POLICY: Record<string, { sectionId: string; keywords: RegExp }> = {
  NSPrivacyCollectedDataTypeUserID: {
    sectionId: "data-collected",
    keywords: /user\s*id/i,
  },
  NSPrivacyCollectedDataTypeDeviceID: {
    sectionId: "data-collected",
    keywords: /device\s*id/i,
  },
  NSPrivacyCollectedDataTypeCrashData: {
    sectionId: "data-collected",
    keywords: /crash\s*(?:report|data|telemetry)/i,
  },
};

export function checkManifestCoveredByPolicy(
  declaredDataTypes: string[],
  policy: LegalDocument,
  mapping: Record<string, { sectionId: string; keywords: RegExp }> = PRIVACY_DATA_TYPE_TO_POLICY,
): string[] {
  const issues: string[] = [];
  for (const dataType of declaredDataTypes) {
    const rule = mapping[dataType];
    if (!rule) {
      issues.push("Unmapped privacy manifest data type: " + dataType);
      continue;
    }
    const section = policy.sections.find((s) => s.id === rule.sectionId);
    if (!section) {
      issues.push("Missing policy section '" + rule.sectionId + "' for " + dataType);
      continue;
    }
    const text = section.heading + " " + section.paragraphs.join(" ");
    if (!rule.keywords.test(text)) {
      issues.push("Policy section '" + rule.sectionId + "' does not mention " + dataType);
    }
  }
  return issues;
}

export function checkLicensesFreshness(actualJson: string, expectedJson: string): boolean {
  return actualJson === expectedJson;
}

describe("FEAT-25 legal screens and policy guards", () => {
  it("keeps About & Legal route registered and linked from Settings", () => {
    const aboutPath = path.join(REPO_ROOT, "app", "about.tsx");
    const layoutSrc = readFileSync(path.join(REPO_ROOT, "app", "_layout.tsx"), "utf8");
    const settingsSrc = readFileSync(path.join(REPO_ROOT, "app", "(tabs)", "settings.tsx"), "utf8");
    const cardSrc = readFileSync(path.join(REPO_ROOT, "components", "legal", "about-legal-card.tsx"), "utf8");

    expect(existsSync(aboutPath)).toBe(true);
    expect(layoutSrc).toMatch(/Stack\.Screen\s+name="about"/);
    expect(settingsSrc).toContain("<AboutLegalCard");
    expect(cardSrc).toContain('"/about"');
  });

  it("keeps bundled privacy policy and terms versioned and dated", () => {
    for (const doc of [PRIVACY_POLICY, TERMS_OF_USE]) {
      expect(doc.version).toMatch(/^\d+\.\d+\.\d+$/);
      expect(doc.effectiveDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(typeof doc.isDraft).toBe("boolean");
      expect(doc.sections.length).toBeGreaterThan(0);
    }
  });

  it("ensures SUPPORT_CONTACT is a valid HTTPS link and no fake placeholder URLs ship", () => {
    expect(resolveSupportUrl(SUPPORT_CONTACT)).toMatch(/^https:\/\//);
    const cfgSrc = readFileSync(path.join(REPO_ROOT, "lib", "legal", "legal-config.ts"), "utf8");
    expect(cfgSrc).not.toMatch(/example\.(com|org)/i);
    expect(cfgSrc).not.toContain("support@gdot");
  });

  it("ensures every iOS privacy manifest collected data type is covered by Privacy Policy", () => {
    const appJson = JSON.parse(readFileSync(path.join(REPO_ROOT, "app.json"), "utf8"));
    const collected: { NSPrivacyCollectedDataType: string }[] =
      appJson.expo?.ios?.privacyManifests?.NSPrivacyCollectedDataTypes ?? [];
    const types = collected.map((c) => c.NSPrivacyCollectedDataType);
    expect(types.length).toBeGreaterThan(0);
    expect(checkManifestCoveredByPolicy(types, PRIVACY_POLICY)).toEqual([]);
  });

  it("detects unmapped, missing-section, and missing-keyword manifest drift (synthetic fixtures)", () => {
    expect(checkManifestCoveredByPolicy(["NSPrivacyCollectedDataTypePhoneNumber"], PRIVACY_POLICY)).toEqual([
      "Unmapped privacy manifest data type: NSPrivacyCollectedDataTypePhoneNumber",
    ]);
    const emptyPolicy: LegalDocument = {
      id: "privacy",
      title: "Privacy",
      version: "0.0.1",
      effectiveDate: "2026-01-01",
      isDraft: true,
      summary: "",
      sections: [],
    };
    expect(checkManifestCoveredByPolicy(["NSPrivacyCollectedDataTypeUserID"], emptyPolicy)).toEqual([
      "Missing policy section 'data-collected' for NSPrivacyCollectedDataTypeUserID",
    ]);
    const blankSectionPolicy: LegalDocument = {
      ...emptyPolicy,
      sections: [{ id: "data-collected", heading: "Data", paragraphs: ["Nothing relevant here."] }],
    };
    expect(checkManifestCoveredByPolicy(["NSPrivacyCollectedDataTypeDeviceID"], blankSectionPolicy)).toEqual([
      "Policy section 'data-collected' does not mention NSPrivacyCollectedDataTypeDeviceID",
    ]);
  });

  it("ensures lib/legal/licenses.json is fresh relative to package.json and native libsignal", () => {
    const licensesPath = path.join(REPO_ROOT, "lib", "legal", "licenses.json");
    expect(existsSync(licensesPath)).toBe(true);
    const actual = readFileSync(licensesPath, "utf8");
    const expected = serializeLicenses(buildLicenseEntries(REPO_ROOT));
    expect(checkLicensesFreshness(actual, expected)).toBe(true);
    expect(checkLicensesFreshness(actual, serializeLicenses([]))).toBe(false);
  });

  it("keeps sign-up consent text, reader links, and acceptance recording in register.tsx", () => {
    const regSrc = readFileSync(path.join(REPO_ROOT, "app", "(auth)", "register.tsx"), "utf8");
    expect(regSrc).toContain("register.agree");
    const authLocaleSrc = readFileSync(path.join(REPO_ROOT, "locales", "en", "auth.ts"), "utf8");
    expect(authLocaleSrc).toContain("By creating an account you agree to the");
    expect(regSrc).toContain("register-terms-link");
    expect(regSrc).toContain("register-privacy-link");
    expect(regSrc).toContain("recordLegalAcceptance");
  });

  it("uses FlashList rather than FlatList for the licenses list", () => {
    const src = readFileSync(path.join(REPO_ROOT, "components", "legal", "open-source-licenses-modal.tsx"), "utf8");
    expect(src).toContain("FlashList");
    expect(src).not.toMatch(/\bFlatList\b/);
  });
});
