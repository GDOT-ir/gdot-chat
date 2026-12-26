import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const SERVER_ROOT = path.join(REPO_ROOT, "server");

const FORBIDDEN_PATTERNS: ReadonlyArray<{ name: string; regex: RegExp }> = [
  { name: "DISABLE TRIGGER", regex: /\bDISABLE\s+TRIGGER\b/i },
  { name: "session_replication_role", regex: /\bsession_replication_role\b/i },
  { name: "ALTER TABLE ... TRIGGER", regex: /\bALTER\s+TABLE\b[\s\S]{0,160}?\bTRIGGER\b/i },
];

export interface TriggerBypassHit {
  file: string;
  pattern: string;
}

function isExemptPath(relPosix: string): boolean {
  return (
    relPosix.includes("/obj/") ||
    relPosix.includes("/bin/") ||
    relPosix.includes("/Migrations/") ||
    relPosix.startsWith("server/GdotChat.Tests/") ||
    relPosix.includes("/GdotChat.Tests/")
  );
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/[^\n]*/g, " ");
}

export function scanSourceForTriggerBypass(relPath: string, content: string): TriggerBypassHit[] {
  const relPosix = relPath.replace(/\\/g, "/");
  if (isExemptPath(relPosix)) return [];
  const code = stripComments(content);
  const hits: TriggerBypassHit[] = [];
  for (const { name, regex } of FORBIDDEN_PATTERNS) {
    if (regex.test(code)) {
      hits.push({ file: relPosix, pattern: name });
    }
  }
  return hits;
}

function walkCsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      if (entry === "bin" || entry === "obj" || entry === "node_modules") continue;
      walkCsFiles(full, out);
    } else if (entry.endsWith(".cs")) {
      out.push(full);
    }
  }
  return out;
}

describe("SEC-87: no database trigger-bypass statements outside server/**/Migrations/", () => {
  it("flags synthetic DISABLE TRIGGER, session_replication_role, and ALTER TABLE ... TRIGGER in app code", () => {
    const appPath = "server/GdotChat.Api/Services/BadCleanup.cs";
    expect(
      scanSourceForTriggerBypass(appPath, 'await db.Database.ExecuteSqlRawAsync("ALTER TABLE group_membership_ops DISABLE TRIGGER all;");'),
    ).toEqual([
      { file: appPath, pattern: "DISABLE TRIGGER" },
      { file: appPath, pattern: "ALTER TABLE ... TRIGGER" },
    ]);
    expect(
      scanSourceForTriggerBypass(appPath, 'await db.Database.ExecuteSqlRawAsync("SET LOCAL session_replication_role = replica;");'),
    ).toEqual([{ file: appPath, pattern: "session_replication_role" }]);
    expect(
      scanSourceForTriggerBypass(appPath, 'await db.Database.ExecuteSqlRawAsync("ALTER TABLE device_lists ENABLE TRIGGER device_lists_append_only;");'),
    ).toEqual([{ file: appPath, pattern: "ALTER TABLE ... TRIGGER" }]);
  });

  it("allows trigger statements inside server/**/Migrations/", () => {
    const migPath = "server/GdotChat.Infrastructure/Persistence/Migrations/20261226185500_PurgeUnverifiedFederatedGroupOps.cs";
    const sql = 'migrationBuilder.Sql("ALTER TABLE group_membership_ops DISABLE TRIGGER group_membership_ops_append_only;");';
    expect(scanSourceForTriggerBypass(migPath, sql)).toEqual([]);
  });

  it("ignores forbidden text inside comments and test files", () => {
    const testPath = "server/GdotChat.Tests/Security/ExampleTests.cs";
    const testCode = 'Assert.DoesNotContain("DISABLE TRIGGER", sql); // session_replication_role';
    expect(scanSourceForTriggerBypass(testPath, testCode)).toEqual([]);

    const appComment = "// Never run DISABLE TRIGGER or SET session_replication_role = replica in app code.";
    expect(scanSourceForTriggerBypass("server/GdotChat.Api/Services/Safe.cs", appComment)).toEqual([]);
  });

  it("finds zero trigger-bypass statements across real non-test server source files", () => {
    const hits: TriggerBypassHit[] = [];
    for (const full of walkCsFiles(SERVER_ROOT)) {
      const rel = path.relative(REPO_ROOT, full);
      const content = readFileSync(full, "utf8");
      hits.push(...scanSourceForTriggerBypass(rel, content));
    }
    expect(hits).toEqual([]);
  });
});
