import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(__dirname, "..", "..");

type Entry = {
  raw: string;
  reason: string;
  commit?: string;
  file?: string;
  rule?: string;
  line?: string;
};

function parseIgnore(content: string): Entry[] {
  const entries: Entry[] = [];
  let comments: string[] = [];
  let reason = "";

  for (const line of content.split(/\r?\n/)) {
    const text = line.trim();
    if (!text) {
      comments = [];
      reason = "";
    } else if (text.startsWith("#")) {
      // A comment after a group starts a new group and needs its own reason.
      if (reason && comments.length === 0) reason = "";
      comments.push(text.slice(1).trim());
    } else {
      if (comments.length > 0) {
        reason = comments.filter(Boolean).join(" ");
        comments = [];
      }
      const match = /^([0-9a-f]{40}):([^:*?\s][^:*?]*?):([a-z0-9]+(?:-[a-z0-9]+)*):([1-9]\d*)$/.exec(text);
      entries.push({
        raw: text,
        reason,
        commit: match?.[1],
        file: match?.[2],
        rule: match?.[3],
        line: match?.[4],
      });
    }
  }
  return entries;
}

function isExpectedCategory(entry: Entry, historicalLine: () => string): boolean {
  const file = entry.file ?? "";
  if (!file || file.startsWith("/") || file.split("/").includes("..")) return false;

  if (
    /(^|\/)(?:__tests__|tests?|fixtures|test-vectors|e2e)\//i.test(file) ||
    /(^|\/)server\/GdotChat\.Tests\//.test(file) ||
    /(?:\.test|\.spec|Test|Tests)\.[A-Za-z]+$/.test(file)
  ) return true;
  if (/^docs\//.test(file) || /(^|\/)README(?:\.[A-Za-z]+)?$/i.test(file)) return true;
  if (/^(?:plugins|scripts)\//.test(file)) return true;
  if (/^deploy\/scripts\//.test(file)) return true;
  if (/(^|\/)(?:docker-)?compose[^/]*\.ya?ml$/.test(file)) {
    return historicalLine().includes("${");
  }
  // The only CI-workflow exception is the disposable database password.
  if (file === ".github/workflows/ci.yml") {
    return entry.rule === "gdot-postgres-password" && /dummy.*CI database/i.test(entry.reason);
  }
  return false;
}

const entries = parseIgnore(readFileSync(path.join(repoRoot, ".gitleaksignore"), "utf8"));

describe(".gitleaksignore", () => {
  it("contains only well-formed commit:path:rule:line fingerprints", () => {
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.filter((entry) => !entry.commit).map((entry) => entry.raw)).toEqual([]);
  });

  it("gives every fingerprint a reason comment", () => {
    expect(entries.filter((entry) => !entry.reason).map((entry) => entry.raw)).toEqual([]);
  });

  it("limits fingerprints to reviewed non-production categories", () => {
    // Use the working tree so this check also works in shallow CI checkouts.
    const unexpected = entries.filter((entry) => {
      if (!entry.commit || !entry.file || !entry.line) return true;
      return !isExpectedCategory(entry, () => {
        const file = path.join(repoRoot, entry.file!);
        if (!/variable|reference/i.test(entry.reason) || !existsSync(file)) return "";
        const marker = String.fromCharCode(36) + "{";
        return readFileSync(file, "utf8").includes(marker) ? marker : "";
      });
    });
    expect(unexpected.map((entry) => entry.raw)).toEqual([]);
  });

  it("contains no duplicate fingerprints", () => {
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const entry of entries) {
      if (seen.has(entry.raw)) duplicates.add(entry.raw);
      seen.add(entry.raw);
    }
    expect([...duplicates]).toEqual([]);
  });

  it("recognizes grouped reasons and rejects unexplained or broad entries in a synthetic fixture", () => {
    const commit = "a".repeat(40);
    const fixture = [
      "# fake JWT in test",
      commit + ":lib/example.test.ts:jwt:1",
      commit + ":lib/example.test.ts:jwt:2",
      "",
      commit + ":app/index.ts:jwt:3",
      "",
      "# broad entry",
      "lib/**",
    ].join("\n");
    const parsed = parseIgnore(fixture);
    expect(parsed.map((entry) => entry.reason)).toEqual([
      "fake JWT in test",
      "fake JWT in test",
      "",
      "broad entry",
    ]);
    expect(parsed[3]!.commit).toBeUndefined();
    expect(isExpectedCategory(parsed[0]!, () => "")).toBe(true);
    expect(isExpectedCategory(parsed[2]!, () => "")).toBe(false);
    expect(isExpectedCategory(parsed[3]!, () => "")).toBe(false);
    const compose = parseIgnore("# variable reference\n" + commit + ":server/docker-compose.yml:gdot-postgres-password:1")[0]!;
    expect(isExpectedCategory(compose, () => "POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:?required}")).toBe(true);
    expect(isExpectedCategory(compose, () => "POSTGRES_PASSWORD: literal")).toBe(false);
  });
});
