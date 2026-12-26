import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * PERF-36 / PERF-37 ratchet guard: forbids SELECT * (and SELECT alias.* / SELECT DISTINCT *)
 * across ALL non-test, non-migration files under lib/. Zero exceptions.
 * Also enforces plaintext-free outbox metadata scans and ciphertext-free quarantine metadata scans.
 */

export const OUTBOX_STORE_REL_PATH = "lib/db/outbox-store.ts";
export const QUARANTINE_STORE_REL_PATH = "lib/db/envelope-quarantine-store.ts";

const SELECT_STAR_RE = /\bSELECT\s+(?:DISTINCT\s+)?(?:[a-zA-Z_][a-zA-Z0-9_]*\s*\.\s*)?\*/gi;
const SKIP_DIRS = new Set(["migrations", "test", "__tests__"]);

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/\/\/.*$/gm, "");
}

export function findSelectStarViolations(source: string, fileLabel: string): string[] {
  const cleaned = stripComments(source);
  const violations: string[] = [];
  let match: RegExpExecArray | null;
  SELECT_STAR_RE.lastIndex = 0;
  while ((match = SELECT_STAR_RE.exec(cleaned)) !== null) {
    const line = cleaned.slice(0, match.index).split("\n").length;
    violations.push(`${fileLabel}:${line}: forbidden "${match[0].replace(/\s+/g, " ")}" — use explicit column list`);
  }
  return violations;
}

export function scanDirectoryForSelectStar(rootDir: string, repoRoot: string = path.dirname(rootDir)): string[] {
  const violations: string[] = [];
  const walk = (dir: string) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) continue;
        walk(full);
      } else if (/\.tsx?$/.test(ent.name) && !/\.test\.tsx?$/.test(ent.name)) {
        const rel = path.relative(repoRoot, full).replace(/\\/g, "/");
        violations.push(...findSelectStarViolations(readFileSync(full, "utf8"), rel));
      }
    }
  };
  walk(rootDir);
  return violations;
}

export function checkOutboxMetadataDiscipline(source: string): string[] {
  const issues: string[] = [];
  if (!source.includes("OUTBOX_META_COLUMNS")) {
    issues.push("outbox-store.ts must define OUTBOX_META_COLUMNS without plaintext");
  } else {
    const metaMatch = source.match(/const OUTBOX_META_COLUMNS =\s*([\s\S]*?);/);
    if (metaMatch && /\bplaintext\b/.test(metaMatch[1]!)) {
      issues.push("OUTBOX_META_COLUMNS must not include plaintext");
    }
  }
  for (const fn of [
    "listPendingMetadataForPeerDevice",
    "listPendingMetadataForConversation",
    "listPendingGroupMetadata",
  ]) {
    if (!source.includes(fn)) {
      issues.push(`outbox-store.ts missing lightweight metadata query: ${fn}`);
    }
  }
  const trimMatch = source.match(/async trimConversation\([\s\S]*?\n  \}/);
  if (!trimMatch) {
    issues.push("outbox-store.ts missing trimConversation");
  } else if (/\bplaintext\b/.test(trimMatch[0]!)) {
    issues.push("trimConversation must not load plaintext");
  }
  return issues;
}

export function checkQuarantineMetadataDiscipline(source: string): string[] {
  const issues: string[] = [];
  if (!source.includes("QUARANTINE_META_COLUMNS")) {
    issues.push("envelope-quarantine-store.ts must define QUARANTINE_META_COLUMNS without ciphertext");
  } else {
    const metaMatch = source.match(/const QUARANTINE_META_COLUMNS =\s*([\s\S]*?);/);
    if (metaMatch && /\bciphertext\b/.test(metaMatch[1]!)) {
      issues.push("QUARANTINE_META_COLUMNS must not include ciphertext");
    }
  }
  if (!source.includes("listPendingMessageRequestMetadata")) {
    issues.push("envelope-quarantine-store.ts missing listPendingMessageRequestMetadata");
  }
  return issues;
}
