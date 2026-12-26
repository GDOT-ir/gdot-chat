import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

export type NativeNetworkViolationKind =
  | "unbounded-cached-thread-pool"
  | "unbounded-fixed-thread-pool"
  | "raw-thread-spawn"
  | "swift-concurrent-perform"
  | "swift-raw-thread"
  | "uncapped-registry";

export interface NativeNetworkViolation {
  file: string;
  line: number;
  kind: NativeNetworkViolationKind;
  snippet: string;
  findingId?: string;
  fixHint: string;
}

const MAX_FIXED_POOL_SIZE = 16;

const FINDING_HINTS: Readonly<Record<string, { findingId: string; fixHint: string }>> = {
  "modules/gdot-mesh/android/src/main/java/expo/modules/gdotmesh/GdotMeshModule.kt": {
    findingId: "SEC-63",
    fixHint: "Replace Executors.newCachedThreadPool() with a bounded executor (e.g. Executors.newFixedThreadPool(4) or ThreadPoolExecutor with a bounded queue and RejectedExecutionHandler).",
  },
  "modules/gdot-mesh/android/src/main/java/expo/modules/gdotmesh/WifiDirectTransport.kt": {
    findingId: "SEC-63",
    fixHint: "Replace Executors.newCachedThreadPool() with a bounded executor (e.g. <= 4 threads and a bounded work queue).",
  },
  "modules/gdot-mesh/android/src/main/java/expo/modules/gdotmesh/ClassicBtTransport.kt": {
    findingId: "SEC-63",
    fixHint: "Replace Executors.newCachedThreadPool() with a bounded executor (e.g. <= 4 threads and a bounded work queue).",
  },
  "modules/gdot-mesh/android/src/main/java/expo/modules/gdotmesh/LanHotspotTransport.kt": {
    findingId: "SEC-63",
    fixHint: "Replace Executors.newCachedThreadPool() with a bounded executor (e.g. <= 4 threads and a bounded work queue).",
  },
  "modules/gdot-mesh/android/src/main/java/expo/modules/gdotmesh/MeshPeerRegistry.kt": {
    findingId: "SEC-59/SEC-63",
    fixHint: "Declare a MAX_PEERS constant and enforce eviction/rejection against it inside upsert()/add()/put().",
  },
  "modules/gdot-apk-updater/android/src/main/java/expo/modules/gdotapkupdater/GdotApkUpdaterModule.kt": {
    findingId: "SEC-61",
    fixHint: "Replace raw Thread { ... }.start() with a single-thread/bounded executor so repeated download requests cannot spawn unlimited threads.",
  },
};

const TRANSPORT_FILE_RE = /(Transport|Module|Service|Updater|Server|Client|Listener|Socket|Mesh)/i;
const REGISTRY_FILE_RE = /Registry.(kt|swift)$/i;
const COMMENT_LINE_RE = /^\s*(?:\/\/|\*|\/\*)/;

function hintFor(relPath: string, defaultHint: string): { findingId?: string; fixHint: string } {
  return FINDING_HINTS[relPath] ?? { fixHint: defaultHint };
}

export function scanNativeNetworkSource(relativePath: string, source: string): NativeNetworkViolation[] {
  const file = relativePath.replace(/\\/g, "/");
  const isKt = file.endsWith(".kt");
  const isSwift = file.endsWith(".swift");
  if (!isKt && !isSwift) return [];

  const violations: NativeNetworkViolation[] = [];
  const lines = source.split("\n");
  const isTransportLike = TRANSPORT_FILE_RE.test(path.basename(file));

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    if (COMMENT_LINE_RE.test(raw)) continue;
    const trimmed = raw.trim();

    if (isKt) {
      if (/Executors\.newCachedThreadPool\s*\(/.test(raw)) {
        const h = hintFor(file, "Replace Executors.newCachedThreadPool() with a bounded ThreadPoolExecutor.");
        violations.push({ file, line: i + 1, kind: "unbounded-cached-thread-pool", snippet: trimmed, ...h });
      }

      const fixedMatch = /Executors\.newFixedThreadPool\s*\(([^)]*)\)/.exec(raw);
      if (fixedMatch) {
        const arg = fixedMatch[1]!.trim();
        const lit = /^\d+$/.exec(arg);
        if (!lit || Number(lit[0]) > MAX_FIXED_POOL_SIZE) {
          const h = hintFor(file, "Use a small constant pool size (<= " + MAX_FIXED_POOL_SIZE + ") instead of a variable or huge value.");
          violations.push({ file, line: i + 1, kind: "unbounded-fixed-thread-pool", snippet: trimmed, ...h });
        }
      }

      if (isTransportLike && /\b(?:Thread|thread)\s*\{/.test(raw) && !/runOnUiThread\s*\{/.test(raw)) {
        const h = hintFor(file, "Use a bounded shared executor instead of spawning raw Thread { } blocks.");
        violations.push({ file, line: i + 1, kind: "raw-thread-spawn", snippet: trimmed, ...h });
      }
    }

    if (isSwift && isTransportLike) {
      if (/DispatchQueue\.concurrentPerform\s*\(/.test(raw)) {
        const h = hintFor(file, "Avoid unbounded DispatchQueue.concurrentPerform in network transports; use a serial/bounded OperationQueue.");
        violations.push({ file, line: i + 1, kind: "swift-concurrent-perform", snippet: trimmed, ...h });
      }
      if (/\bThread\s*\(/.test(raw)) {
        const h = hintFor(file, "Use a bounded OperationQueue or DispatchQueue instead of spawning raw Thread() instances.");
        violations.push({ file, line: i + 1, kind: "swift-raw-thread", snippet: trimmed, ...h });
      }
    }
  }

  // Registry cap heuristic: files named *Registry*.{kt,swift} must declare a MAX_* constant
  // and reference it inside the insert/upsert/put/add path.
  if (REGISTRY_FILE_RE.test(file)) {
    const capConstMatch = /\b(?:val|let|const|static\s+let)\s+(MAX_[A-Z0-9_]*|max(?:Peers|Entries|Size|Items|Count)\w*)\b/.exec(source);
    const hasCapConst = capConstMatch !== null;
    const capName = capConstMatch?.[1];
    let usedInWritePath = false;
    if (capName) {
      const refCount = source.match(new RegExp("\\b" + capName + "\\b", "g"))?.length ?? 0;
      const hasSizeCheck = /\b(?:size|count)\s*(?:>=|>|<=|<)/.test(source);
      usedInWritePath = refCount >= 2 && hasSizeCheck;
    }
    if (!hasCapConst || !usedInWritePath) {
      const lineIdx = lines.findIndex((l) => /\bclass\s+\w*Registry\b|\bstruct\s+\w*Registry\b/.test(l));
      const h = hintFor(file, "Declare a MAX_PEERS/maxSize constant and enforce it against map.size/count inside upsert()/put()/add().");
      violations.push({
        file,
        line: lineIdx >= 0 ? lineIdx + 1 : 1,
        kind: "uncapped-registry",
        snippet: lineIdx >= 0 ? lines[lineIdx]!.trim() : path.basename(file),
        ...h,
      });
    }
  }

  return violations;
}

function walkNativeFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (["build", ".gradle", "Pods", "Frameworks", "node_modules"].includes(entry.name)) continue;
      walkNativeFiles(full, out);
    } else if (entry.isFile() && (entry.name.endsWith(".kt") || entry.name.endsWith(".swift"))) {
      const norm = full.replace(/\\/g, "/");
      if (norm.includes("/android/") || norm.includes("/ios/")) {
        out.push(full);
      }
    }
  }
  return out;
}

export function scanRepoNativeNetwork(repoRoot: string): NativeNetworkViolation[] {
  const files = walkNativeFiles(path.join(repoRoot, "modules")).sort();
  const out: NativeNetworkViolation[] = [];
  for (const full of files) {
    const rel = path.relative(repoRoot, full).replace(/\\/g, "/");
    out.push(...scanNativeNetworkSource(rel, readFileSync(full, "utf8")));
  }
  return out;
}

