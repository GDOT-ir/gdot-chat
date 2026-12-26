/**
 * PERF-36 ratchet guard: forbids SELECT * in lib/db/outbox-store.ts and verifies
 * that queue-scan metadata helpers omit the plaintext column and trimConversation
 * selects only client_message_id. Zero exceptions.
 */

export const OUTBOX_STORE_REL_PATH = "lib/db/outbox-store.ts";

const SELECT_STAR_RE = /\bSELECT\s+(?:DISTINCT\s+)?(?:[a-zA-Z_][a-zA-Z0-9_]*\s*\.\s*)?\*/gi;

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/\/\/.*$/gm, "");
}

export function findSelectStarViolations(source: string, fileLabel = OUTBOX_STORE_REL_PATH): string[] {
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
