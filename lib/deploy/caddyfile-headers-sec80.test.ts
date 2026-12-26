import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const CADDYFILE_PATH = resolve(__dirname, "../../deploy/Caddyfile");
const EXPECTED_CSP = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

function extractHeaderValue(caddyfile: string, headerName: string): string | null {
  const re = new RegExp("^\\s*" + headerName + '\\s+"([^"]+)"\\s*$', "m");
  const match = caddyfile.match(re);
  return match ? match[1] : null;
}

const REQUIRED_DENIED_FEATURES = [
  "camera=()",
  "microphone=()",
  "geolocation=()",
  "payment=()",
  "usb=()",
  "bluetooth=()",
  "accelerometer=()",
  "gyroscope=()",
  "magnetometer=()",
  "display-capture=()",
  "fullscreen=()",
  "interest-cohort=()",
];

function auditCaddyfileHeaders(caddyfile: string): string[] {
  const issues: string[] = [];
  const csp = extractHeaderValue(caddyfile, "Content-Security-Policy");
  if (csp !== EXPECTED_CSP) {
    issues.push("Content-Security-Policy mismatch: got " + (csp ?? "<missing>"));
  }
  const pp = extractHeaderValue(caddyfile, "Permissions-Policy");
  if (!pp) {
    issues.push("Permissions-Policy header missing");
  } else {
    for (const feature of REQUIRED_DENIED_FEATURES) {
      if (!pp.includes(feature)) {
        issues.push("Permissions-Policy missing denial for " + feature);
      }
    }
  }
  return issues;
}

describe("SEC-80 Caddyfile security headers", () => {
  it("sets strict Content-Security-Policy and Permissions-Policy denying all features", () => {
    const caddyfile = readFileSync(CADDYFILE_PATH, "utf8");
    expect(auditCaddyfileHeaders(caddyfile)).toEqual([]);
  });

  it("flags missing or weakened Content-Security-Policy in synthetic fixture", () => {
    const fixture = [
      "example.test {",
      "  header {",
      "    Content-Security-Policy \"default-src 'self'\"",
      '    Permissions-Policy "camera=()"',
      "  }",
      "}",
    ].join("\n");
    const issues = auditCaddyfileHeaders(fixture);
    expect(issues.some((i) => i.includes("Content-Security-Policy"))).toBe(true);
    expect(issues.some((i) => i.includes("microphone=()"))).toBe(true);
  });

  it("flags missing Permissions-Policy header in synthetic fixture", () => {
    const fixture = [
      "example.test {",
      "  header {",
      '    Content-Security-Policy "' + EXPECTED_CSP + '"',
      "  }",
      "}",
    ].join("\n");
    expect(auditCaddyfileHeaders(fixture)).toEqual(["Permissions-Policy header missing"]);
  });

  it("preserves proxy and static/APK download route handling without stripping headers", () => {
    const caddyfile = readFileSync(CADDYFILE_PATH, "utf8");
    expect(caddyfile).toContain("reverse_proxy");
    expect(caddyfile).not.toMatch(/-Content-Security-Policy/i);
    expect(caddyfile).not.toMatch(/-Permissions-Policy/i);
  });
});
