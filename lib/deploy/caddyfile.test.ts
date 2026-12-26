/**
 * SEC-40 regression guard: deploy/Caddyfile blocks /metrics and all subpaths
 * (including /metrics/ and /metrics/anything) with 404 while preserving routes and headers.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "../..");

export interface RespondRule {
  matcher: string;
  status: number;
}

export function parseRespondRules(caddyfile: string): RespondRule[] {
  const rules: RespondRule[] = [];
  for (const raw of caddyfile.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = line.match(/^respond\s+(\S+)\s+(\d{3})\b/);
    if (m) rules.push({ matcher: m[1]!, status: Number.parseInt(m[2]!, 10) });
  }
  return rules;
}

export function caddyPathMatches(matcher: string, requestPath: string): boolean {
  if (matcher.endsWith("*")) {
    return requestPath.startsWith(matcher.slice(0, -1));
  }
  return requestPath === matcher;
}

export function auditMetricsBlocked(caddyfile: string): string[] {
  const rules = parseRespondRules(caddyfile).filter((r) => r.status === 404);
  const paths = ["/metrics", "/metrics/", "/metrics/prometheus", "/metrics/a/b"];
  const issues: string[] = [];
  for (const reqPath of paths) {
    if (!rules.some((r) => caddyPathMatches(r.matcher, reqPath))) {
      issues.push("Caddyfile does not return 404 for " + reqPath);
    }
  }
  return issues;
}

describe("SEC-40: deploy/Caddyfile blocks /metrics wildcard", () => {
  const caddyfile = readFileSync(path.join(root, "deploy/Caddyfile"), "utf8");

  it("blocks /metrics, /metrics/, and /metrics/* with 404", () => {
    expect(caddyfile).toContain("respond /metrics* 404");
    expect(auditMetricsBlocked(caddyfile)).toEqual([]);
  });

  it("preserves security headers and required reverse-proxy routes", () => {
    for (const expected of [
      'Strict-Transport-Security "max-age=31536000; includeSubDomains"',
      'X-Content-Type-Options "nosniff"',
      'X-Frame-Options "DENY"',
      'Referrer-Policy "no-referrer"',
      "-Server",
      "handle /health",
      "handle /ready",
      "handle /hubs/messages*",
      "handle /hubs/notify*",
      "reverse_proxy api:8080",
    ]) {
      expect(caddyfile).toContain(expected);
    }
  });

  it("guard rejects exact-match-only /metrics, missing rule, and non-404 status", () => {
    const exactOnly = "example.com {\n    respond /metrics 404\n}";
    expect(auditMetricsBlocked(exactOnly)).toEqual([
      "Caddyfile does not return 404 for /metrics/",
      "Caddyfile does not return 404 for /metrics/prometheus",
      "Caddyfile does not return 404 for /metrics/a/b",
    ]);
    expect(auditMetricsBlocked("example.com {\n    respond /metrics* 200\n}").length).toBe(4);
    expect(auditMetricsBlocked("example.com {\n    reverse_proxy api:8080\n}").length).toBe(4);
  });
});
