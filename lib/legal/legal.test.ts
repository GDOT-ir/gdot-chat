import { describe, expect, it } from "vitest";
import {
  PRIVACY_POLICY,
  PRIVACY_POLICY_URL,
  SUPPORT_CONTACT,
  TERMS_OF_USE,
  TERMS_OF_USE_URL,
  operatorContactHref,
  resolveSupportUrl,
  sanitizeOperatorContact,
  validateHttpsUrl,
} from "./index";
import { parseServerInfo } from "@/lib/servers/server-info";
import { useSettingsStore } from "@/stores/settings-store";

describe("legal config and validators", () => {
  it("configures the owner-provided GitHub support URL and leaves policy/terms URLs unset", () => {
    expect(SUPPORT_CONTACT.type).toBe("url");
    expect(SUPPORT_CONTACT.label).toBe("GitHub");
    expect(SUPPORT_CONTACT.url).toBe("https://github.com/amirmatinjamshidi-rgb/gdot-chat");
    expect(resolveSupportUrl(SUPPORT_CONTACT)).toBe(SUPPORT_CONTACT.url);
    expect(PRIVACY_POLICY_URL).toBeNull();
    expect(TERMS_OF_USE_URL).toBeNull();
  });

  it("accepts valid HTTPS URLs and rejects insecure or malformed URLs", () => {
    expect(validateHttpsUrl("https://example.org/privacy")).toBe("https://example.org/privacy");
    expect(validateHttpsUrl("  https://example.org:8443/terms?v=1  ")).toBe("https://example.org:8443/terms?v=1");
    expect(validateHttpsUrl("http://example.org/privacy")).toBeNull();
    expect(validateHttpsUrl("javascript:alert(1)")).toBeNull();
    expect(validateHttpsUrl("https://user:pass@example.org/privacy")).toBeNull();
    expect(validateHttpsUrl("https://example.org/a\nb")).toBeNull();
    expect(validateHttpsUrl("https://" + "a".repeat(500))).toBeNull();
    expect(validateHttpsUrl(null)).toBeNull();
    expect(validateHttpsUrl(123)).toBeNull();
  });

  it("sanitizes operator contacts safely", () => {
    expect(sanitizeOperatorContact("mailto:ops@example.org")).toBe("mailto:ops@example.org");
    expect(operatorContactHref("mailto:ops@example.org")).toBe("mailto:ops@example.org");
    expect(sanitizeOperatorContact("ops@example.org")).toBe("ops@example.org");
    expect(operatorContactHref("ops@example.org")).toBe("mailto:ops@example.org");
    expect(sanitizeOperatorContact("https://ops.example.org/support")).toBe("https://ops.example.org/support");
    expect(operatorContactHref("https://ops.example.org/support")).toBe("https://ops.example.org/support");
    expect(sanitizeOperatorContact("@admin-handle")).toBe("@admin-handle");
    expect(operatorContactHref("@admin-handle")).toBeNull();
    expect(sanitizeOperatorContact("http://ops.example.org")).toBeNull();
    expect(sanitizeOperatorContact("javascript:alert(1)")).toBeNull();
    expect(sanitizeOperatorContact("bad\ncontact")).toBeNull();
    expect(sanitizeOperatorContact("mailto:not-an-email")).toBeNull();
  });

  it("validates bundled document metadata and GitHub support references", () => {
    for (const doc of [PRIVACY_POLICY, TERMS_OF_USE]) {
      expect(doc.version).toMatch(/^\d+\.\d+\.\d+$/);
      expect(doc.effectiveDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(doc.isDraft).toBe(true);
      expect(doc.sections.length).toBeGreaterThanOrEqual(8);
      const allText = doc.sections.flatMap((s) => s.paragraphs).join(" ");
      expect(allText).toContain(SUPPORT_CONTACT.url);
    }
  });
});

describe("server info legal fields", () => {
  const base = {
    serverId: "11111111-2222-4333-8444-555555555555",
    name: "Test Server",
    minClientVersion: "0.4.0",
    ktPublicKey: null,
    loginOrigin: "gdot-chat",
    pinRotations: [],
    caPins: [],
  };

  it("parses valid HTTPS legal fields and drops insecure values", () => {
    const parsed = parseServerInfo({
      ...base,
      privacyPolicyUrl: "https://chat.test/privacy",
      termsUrl: "http://chat.test/terms",
      operatorContact: "admin@chat.test",
    });
    expect(parsed.privacyPolicyUrl).toBe("https://chat.test/privacy");
    expect(parsed.termsUrl).toBeNull();
    expect(parsed.operatorContact).toBe("admin@chat.test");
  });

  it("defaults missing legal fields to null", () => {
    const parsed = parseServerInfo(base);
    expect(parsed.privacyPolicyUrl).toBeNull();
    expect(parsed.termsUrl).toBeNull();
    expect(parsed.operatorContact).toBeNull();
  });
});

describe("settings store legal acceptance", () => {
  it("records accepted policy and terms versions", () => {
    useSettingsStore.setState({ acceptedLegalVersions: null });
    useSettingsStore.getState().recordLegalAcceptance("1.0.0", "1.0.0", 1700000000000);
    expect(useSettingsStore.getState().acceptedLegalVersions).toEqual({
      privacyVersion: "1.0.0",
      termsVersion: "1.0.0",
      acceptedAtMs: 1700000000000,
    });
  });
});
