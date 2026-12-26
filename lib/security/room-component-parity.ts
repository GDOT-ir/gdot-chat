import { readFileSync } from "node:fs";

export interface ParityAllowlistEntry {
  category: "ROOM-COUNTERPART" | "ONE-TO-ONE-ONLY" | "GROUP-ONLY";
  reason: string;
}

export interface ParityDiff {
  side: "primary-only" | "secondary-only";
  primaryFile: string;
  secondaryFile: string;
  component: string;
  findingId?: string;
  fixHint: string;
}

export const ROOM_PARITY_ALLOWLIST: Readonly<Record<string, ParityAllowlistEntry>> = Object.freeze({
  "app/ChatRoom.tsx::ChatMessageRow": {
    category: "ROOM-COUNTERPART",
    reason: "1:1 message row component paired with GroupMessageRow in GroupRoom.tsx.",
  },
  "app/GroupRoom.tsx::GroupMessageRow": {
    category: "ROOM-COUNTERPART",
    reason: "Group message row component paired with ChatMessageRow in ChatRoom.tsx.",
  },
  "app/ChatRoom.tsx::MessageRequestView": {
    category: "ONE-TO-ONE-ONLY",
    reason: "1:1 message-request accept/decline gate; groups use GroupInviteBanner.",
  },
  "app/GroupRoom.tsx::GroupInviteBanner": {
    category: "GROUP-ONLY",
    reason: "Group invite accept/decline banner; 1:1 chats use MessageRequestView.",
  },
  "app/GroupRoom.tsx::ScalePressable": {
    category: "GROUP-ONLY",
    reason: "Wraps the group-specific unverified-member confirmation banner (group-confirm-members).",
  },
  "app/GroupRoom.tsx::ThemedText": {
    category: "GROUP-ONLY",
    reason: "Renders the group empty-state label and group-confirm-members banner text inside GroupRoom.tsx.",
  },
});

export const ROOM_PARITY_ALLOWLIST_CAPS: Readonly<Record<string, number>> = Object.freeze({
  "ROOM-COUNTERPART": 2,
  "ONE-TO-ONE-ONLY": 1,
  "GROUP-ONLY": 3,
});

const FINDING_HINTS: Readonly<Record<string, { findingId: string; fixHint: string }>> = {
  "app/ChatRoom.tsx::FederatedDomainBadge": {
    findingId: "FEAT-34",
    fixHint: "Render FederatedDomainBadge in GroupRoom.tsx (and GroupInfo.tsx) for federated groups/peers so 1:1 and group rooms have parity.",
  },
};

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/\/\/[^\n]*/g, (m) => " ".repeat(m.length));
}

/**
 * Extracts React component names actually rendered as JSX tags in a TSX file.
 * Filters out TypeScript generic type arguments (e.g. FlashList<LocalMessage>, useRef<Handle>)
 * by requiring that the identifier is NOT imported purely as a type and is NOT only used as a type alias/interface.
 */
export function extractRenderedComponents(source: string): Set<string> {
  const clean = stripComments(source);
  const typeOnly = new Set<string>();
  const valueImported = new Set<string>();

  // Collect import type { A, B } and inline type specifiers
  for (const m of clean.matchAll(/import\s+type\s+\{([^}]+)\}\s+from\s+["'][^"']+["']/g)) {
    for (const part of m[1]!.split(",")) {
      const name = part.trim().split(/\s+as\s+/).pop()?.trim();
      if (name) typeOnly.add(name);
    }
  }
  for (const m of clean.matchAll(/import\s+type\s+([A-Z][A-Za-z0-9_]*)\s+from\s+["'][^"']+["']/g)) {
    typeOnly.add(m[1]!);
  }
  for (const m of clean.matchAll(/import\s+\{([^}]+)\}\s+from\s+["'][^"']+["']/g)) {
    for (const part of m[1]!.split(",")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith("type ")) {
        const name = trimmed.slice(5).trim().split(/\s+as\s+/).pop()?.trim();
        if (name) typeOnly.add(name);
      } else {
        const name = trimmed.split(/\s+as\s+/).pop()?.trim();
        if (name && /^[A-Z]/.test(name)) valueImported.add(name);
      }
    }
  }
  for (const m of clean.matchAll(/import\s+([A-Z][A-Za-z0-9_]*)\s*(?:,|from)/g)) {
    valueImported.add(m[1]!);
  }

  // Also capture local component definitions (function Foo / const Foo =)
  const localDefined = new Set<string>();
  for (const m of clean.matchAll(/\b(?:function|const)\s+([A-Z][A-Za-z0-9_]*)\b/g)) {
    localDefined.add(m[1]!);
  }

  // Collect JSX opening/self-closing tags: skip generic type args directly attached to an identifier
  const rendered = new Set<string>();
  const jsxTagRe = /<([A-Z][A-Za-z0-9_]*)(?=[\s/>])/g;
  let match: RegExpExecArray | null;
  while ((match = jsxTagRe.exec(clean)) !== null) {
    const name = match[1]!;
    const idx = match.index;
    const prev = idx > 0 ? clean[idx - 1]! : " ";
    if (/[A-Za-z0-9_\])]/.test(prev)) continue;
    if (typeOnly.has(name) && !valueImported.has(name)) continue;
    if (!valueImported.has(name) && !localDefined.has(name)) continue;
    rendered.add(name);
  }
  return rendered;
}

export function diffRoomComponents(
  primaryFile: string,
  primarySource: string,
  secondaryFile: string,
  secondarySource: string,
): { primaryOnly: string[]; secondaryOnly: string[]; diffs: ParityDiff[] } {
  const a = extractRenderedComponents(primarySource);
  const b = extractRenderedComponents(secondarySource);

  const primaryOnly = [...a].filter((c) => !b.has(c)).sort();
  const secondaryOnly = [...b].filter((c) => !a.has(c)).sort();

  const diffs: ParityDiff[] = [];
  for (const c of primaryOnly) {
    const key = primaryFile + "::" + c;
    const h = FINDING_HINTS[key] ?? {
      fixHint: "Render " + c + " in " + secondaryFile + " or add a reviewed by-design reason to ROOM_PARITY_ALLOWLIST.",
    };
    diffs.push({ side: "primary-only", primaryFile, secondaryFile, component: c, ...h });
  }
  for (const c of secondaryOnly) {
    const key = secondaryFile + "::" + c;
    const h = FINDING_HINTS[key] ?? {
      fixHint: "Render " + c + " in " + primaryFile + " or add a reviewed by-design reason to ROOM_PARITY_ALLOWLIST.",
    };
    diffs.push({ side: "secondary-only", primaryFile, secondaryFile, component: c, ...h });
  }
  return { primaryOnly, secondaryOnly, diffs };
}

export function diffRoomFiles(primaryPath: string, primaryRel: string, secondaryPath: string, secondaryRel: string) {
  return diffRoomComponents(
    primaryRel,
    readFileSync(primaryPath, "utf8"),
    secondaryRel,
    readFileSync(secondaryPath, "utf8"),
  );
}

