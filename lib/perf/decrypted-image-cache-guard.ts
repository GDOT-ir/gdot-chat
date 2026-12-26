import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

export type ImageCacheViolationKind =
  | "rn-image-import"
  | "rn-image-namespace"
  | "rn-image-require"
  | "expo-image-missing-cache-policy"
  | "expo-image-disk-cache-policy";

export interface ImageCacheViolation {
  file: string;
  line: number;
  kind: ImageCacheViolationKind;
  snippet: string;
  findingId?: string;
  fixHint: string;
}

export interface ImageGuardAllowlistEntry {
  category: "NON-MEDIA-PLACEHOLDER";
  reason: string;
}

// Genuinely non-v6 placeholder avatar (never renders decrypted message media).
// PERF-33 files (components/image-message-bubble.tsx, components/image-viewer-modal.tsx)
// are intentionally NOT allow-listed so this guard fails on them.
export const IMAGE_CACHE_ALLOWLIST: Readonly<Record<string, ImageGuardAllowlistEntry>> = Object.freeze({
  "components/profile-avatar.tsx": {
    category: "NON-MEDIA-PLACEHOLDER",
    reason: "Profile tab avatar placeholder; current caller passes initials only (never decrypted message media).",
  },
});

export const IMAGE_CACHE_ALLOWLIST_CAPS: Readonly<Record<string, number>> = Object.freeze({
  "NON-MEDIA-PLACEHOLDER": 1,
});

const FINDING_HINTS: Readonly<Record<string, { findingId: string; fixHint: string }>> = {
  "components/image-message-bubble.tsx": {
    findingId: "PERF-33",
    fixHint: 'Replace Image from "react-native" with Image from "expo-image" and set cachePolicy="memory" or cachePolicy="none" so decrypted photos never touch disk cache.',
  },
  "components/image-viewer-modal.tsx": {
    findingId: "PERF-33",
    fixHint: 'Replace Image from "react-native" with Image from "expo-image" and set cachePolicy="memory" or cachePolicy="none" so decrypted photos never touch disk cache.',
  },
};

const TARGET_NAME_RE = /(?:image|media|viewer|attachment|avatar)/i;
const DECRYPTED_CONTENT_RE = /bytesToDataUri|data:\$\{/;
const COMMENT_LINE_RE = /^\s*(?:\/\/|\*|\/\*)/;

export function isTargetFile(relativePath: string, source: string): boolean {
  const norm = relativePath.replace(/\\/g, "/");
  if (!/\.(?:ts|tsx)$/.test(norm)) return false;
  if (/\.(?:test|spec)\.(?:ts|tsx)$/.test(norm)) return false;
  if (norm.startsWith("components/") || norm.startsWith("app/")) {
    return TARGET_NAME_RE.test(path.basename(norm)) || DECRYPTED_CONTENT_RE.test(source);
  }
  return false;
}

export function scanSourceForImageCaching(relativePath: string, source: string): ImageCacheViolation[] {
  const file = relativePath.replace(/\\/g, "/");
  if (!isTargetFile(file, source)) return [];

  const violations: ImageCacheViolation[] = [];
  const lines = source.split("\n");
  const hint = FINDING_HINTS[file];

  const rnImportRe = /import\s+\{([^}]+)\}\s+from\s+["']react-native["']/g;
  for (const m of source.matchAll(rnImportRe)) {
    const startLine = source.slice(0, m.index ?? 0).split("\n").length;
    const specs = m[1]!.split(",").map((s) => s.trim()).filter(Boolean);
    for (const spec of specs) {
      if (spec.startsWith("type ")) continue;
      const localCheck = spec.split(/\s+as\s+/)[0]!.trim();
      if (localCheck === "Image") {
        violations.push({
          file,
          line: startLine,
          kind: "rn-image-import",
          snippet: lines[startLine - 1]?.trim() ?? m[0],
          findingId: hint?.findingId,
          fixHint: hint?.fixHint ?? 'Use expo-image with cachePolicy="memory" or "none" instead of react-native Image.',
        });
      }
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    if (COMMENT_LINE_RE.test(raw)) continue;
    if (/\bRN\.Image\b/.test(raw)) {
      violations.push({
        file,
        line: i + 1,
        kind: "rn-image-namespace",
        snippet: raw.trim(),
        findingId: hint?.findingId,
        fixHint: hint?.fixHint ?? 'Use expo-image with cachePolicy="memory" or "none" instead of RN.Image.',
      });
    }
    if (/require\s*\(\s*["']react-native["']\s*\)\.Image\b/.test(raw) ||
        /\{[^}]*\bImage\b[^}]*\}\s*=\s*require\s*\(\s*["']react-native["']\s*\)/.test(raw)) {
      violations.push({
        file,
        line: i + 1,
        kind: "rn-image-require",
        snippet: raw.trim(),
        findingId: hint?.findingId,
        fixHint: hint?.fixHint ?? 'Use expo-image with cachePolicy="memory" or "none" instead of require("react-native").Image.',
      });
    }
  }

  const expoAliases: string[] = [];
  for (const m of source.matchAll(/import\s+\{([^}]+)\}\s+from\s+["']expo-image["']/g)) {
    for (const part of m[1]!.split(",")) {
      const t = part.trim();
      if (t.startsWith("type ")) continue;
      const [orig, alias] = t.split(/\s+as\s+/).map((x) => x.trim());
      if (orig === "Image") expoAliases.push(alias ?? orig);
    }
  }

  for (const alias of expoAliases) {
    const tagRe = new RegExp("<" + alias + "\\b([\\s\\S]*?)\\/?>", "g");
    for (const m of source.matchAll(tagRe)) {
      const attrs = m[1]!;
      const line = source.slice(0, m.index ?? 0).split("\n").length;
      const policyMatch = /cachePolicy\s*=\s*(?:["'](memory|none|disk|memory-disk)["']|\{\s*["'](memory|none|disk|memory-disk)["']\s*\})/.exec(attrs);
      if (!policyMatch) {
        violations.push({
          file,
          line,
          kind: "expo-image-missing-cache-policy",
          snippet: "<" + alias + " ...>",
          findingId: hint?.findingId,
          fixHint: 'Set cachePolicy="memory" or cachePolicy="none" on expo-image <Image> when rendering media/decrypted content.',
        });
      } else {
        const policy = policyMatch[1] ?? policyMatch[2];
        if (policy === "disk" || policy === "memory-disk") {
          violations.push({
            file,
            line,
            kind: "expo-image-disk-cache-policy",
            snippet: 'cachePolicy="' + policy + '"',
            findingId: hint?.findingId,
            fixHint: 'Change cachePolicy to "memory" or "none" so decrypted media never persists to disk cache.',
          });
        }
      }
    }
  }

  return violations;
}

function walkTsxFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (["node_modules", "__tests__", "dist", "build"].includes(entry.name)) continue;
      walkTsxFiles(full, out);
    } else if (entry.isFile() && /\.(?:ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

export function scanRepoImageCaching(repoRoot: string): ImageCacheViolation[] {
  const out: ImageCacheViolation[] = [];
  for (const sub of ["components", "app"]) {
    const files = walkTsxFiles(path.join(repoRoot, sub)).sort();
    for (const full of files) {
      const rel = path.relative(repoRoot, full).replace(/\\/g, "/");
      out.push(...scanSourceForImageCaching(rel, readFileSync(full, "utf8")));
    }
  }
  return out;
}

