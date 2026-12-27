/**
 * Audit v9 Lightweight Guard (FEAT-52):
 * ApiClient already prepends `/v1` to every request path. Passing a path starting with
 * "/v1/" silently sends requests to "/v1/v1/..." (404). This guard scans production
 * files in lib/, app/, and components/ to prevent that bug class permanently.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(__dirname, "../..");
const DOUBLE_V1_PATTERN =
  /\bapiClient\s*(?:\?\.|\.)\s*(?:get|post|put|patch|delete|getAnonymous|postAnonymous|putAnonymous|deleteAnonymous)\s*(?:<[^>]*>)?\s*\(\s*["'`]\/v1\//g;

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, (m) =>
    "\n".repeat((m.match(/\n/g) ?? []).length),
  );
}

function findDoubleV1Calls(src: string, fileLabel: string): string[] {
  const cleaned = stripComments(src);
  const hits: string[] = [];
  DOUBLE_V1_PATTERN.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = DOUBLE_V1_PATTERN.exec(cleaned)) !== null) {
    const line = (cleaned.slice(0, m.index).match(/\n/g) ?? []).length + 1;
    hits.push(`${fileLabel}:${line}`);
  }
  return hits;
}

function collectProdTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "__tests__") continue;
    const full = path.join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      if (path.relative(REPO_ROOT, full) === "lib/test") continue;
      collectProdTsFiles(full, out);
      continue;
    }
    if (!/\.(ts|tsx)$/.test(entry)) continue;
    if (/\.(test|spec)\.(ts|tsx)$/.test(entry)) continue;
    out.push(full);
  }
  return out;
}

describe("FEAT-52 guard: no /v1/ prefix in ApiClient calls", () => {
  it("detects /v1/ prefixes across apiClient methods and generics", () => {
    const bad = [
      'apiClient.get("/v1/server/info")',
      "core.apiClient.get<{ a: string }>('/v1/server/info')",
      "services.apiClient?.get<{ x?: string }>(\n  `/v1/server/info`\n)",
      'apiClient.post("/v1/messages", body)',
      'apiClient.getAnonymous("/v1/attachments/1/status")',
    ].join("\n");
    expect(findDoubleV1Calls(bad, "bad.ts")).toHaveLength(5);

    const good = [
      'apiClient.get("/server/info")',
      "core.apiClient.get<{ a: string }>('/server/info')",
      'apiClient.post("/messages", body)',
      'fetch(baseUrl + "/v1/server/info")',
      '// apiClient.get("/v1/server/info")',
    ].join("\n");
    expect(findDoubleV1Calls(good, "good.ts")).toEqual([]);
  });

  it("has zero /v1/ prefixes in lib/, app/, and components/ production ApiClient calls", () => {
    const files = [
      ...collectProdTsFiles(path.join(REPO_ROOT, "lib")),
      ...collectProdTsFiles(path.join(REPO_ROOT, "app")),
      ...collectProdTsFiles(path.join(REPO_ROOT, "components")),
    ];
    const violations: string[] = [];
    for (const file of files) {
      const rel = path.relative(REPO_ROOT, file).replace(/\\/g, "/");
      violations.push(...findDoubleV1Calls(readFileSync(file, "utf8"), rel));
    }
    expect(
      violations,
      `Remove duplicate "/v1" prefix from ApiClient call(s):\n  ${violations.join("\n  ")}`,
    ).toEqual([]);
  });
});
