import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..", "..");

export interface FakeSigViolation {
  file: string;
  line: number;
  reason: string;
  snippet: string;
}

const FAKE_64_RE = /new\s+Uint8Array\s*\(\s*64\s*\)|randomBytes\s*\(\s*64\s*\)|new\s+byte\s*\[\s*64\s*\]|RandomNumberGenerator\.GetBytes\s*\(\s*64\s*\)/;
const SIG_CTX_RE = /\b(sig|sigs|signature|Signature|SignatureBase64|DskSignatureBase64|SignedMembership|uskCertSig|crossSig|badSig|dummyDelete)\b|m\.sig|dskCert/i;
const NON_SIG_RE = /\bCipher\s*\(|ciphertext|publicKey|PublicKey/i;
const NEG_MARKER_RE = /negative-sig-test:\s*(.{5,})/;
const REJECTION_ASSERT_RE = /BadRequest|Unauthorized|Forbidden|toThrow|toBe\(false\)|toBe\("failed"\)|toEqual\(\[HIST_KEY_TYPE\]\)|Assert\.False|400|401|403/;

export function scanTestSourceForFakeSigs(relPath: string, content: string): FakeSigViolation[] {
  const lines = content.split(/\r?\n/);
  const violations: FakeSigViolation[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!FAKE_64_RE.test(line)) continue;
    // Only flag lines that are clearly signature values (exclude ciphertexts / public keys).
    if (!SIG_CTX_RE.test(line) && !SIG_CTX_RE.test(lines[i - 1] ?? "")) continue;
    if (NON_SIG_RE.test(line) && !/Signature\s*=|signature\s*:/i.test(line)) continue;

    const nearby = lines.slice(Math.max(0, i - 3), Math.min(lines.length, i + 18)).join("\n");
    const marker = lines.slice(Math.max(0, i - 2), i + 1).map((l) => NEG_MARKER_RE.exec(l)).find(Boolean);
    if (marker) {
      if (!REJECTION_ASSERT_RE.test(nearby)) {
        violations.push({
          file: relPath,
          line: i + 1,
          reason: "negative-sig-test marker is not paired with a rejection assertion within 18 lines",
          snippet: line.trim(),
        });
      }
      continue;
    }
    violations.push({
      file: relPath,
      line: i + 1,
      reason: "dummy/random 64-byte signature without real Ed25519 signing helper or negative-sig-test marker",
      snippet: line.trim(),
    });
  }
  return violations;
}

function walkFiles(dir: string, matcher: (p: string) => boolean, out: string[] = []): string[] {
  let entries: string[];
  try { entries = readdirSync(dir); } catch { return out; }
  for (const name of entries) {
    if (name === "node_modules" || name === "bin" || name === "obj" || name === ".git") continue;
    const full = path.join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walkFiles(full, matcher, out);
    else if (matcher(full)) out.push(full);
  }
  return out;
}

describe("SEC-83: no fake 64-byte signatures in tests", () => {
  it("self-test: flags fake sigs, ignores non-sig bytes, and verifies negative-sig-test assertions", () => {
    expect(scanTestSourceForFakeSigs("a.test.ts", "const sig = new Uint8Array(64);")).toHaveLength(1);
    expect(scanTestSourceForFakeSigs("b.test.ts", "const ciphertext = randomBytes(64);")).toHaveLength(0);
    expect(scanTestSourceForFakeSigs("c.cs", "PublicKey = RandomNumberGenerator.GetBytes(64),")).toHaveLength(0);
    expect(scanTestSourceForFakeSigs("d.test.ts", "// negative-sig-test: bad sig\nconst sig = new Uint8Array(64);\nexpect(ok).toBe(true);")).toHaveLength(1);
    expect(scanTestSourceForFakeSigs("e.test.ts", "// negative-sig-test: bad sig rejected\nconst sig = new Uint8Array(64);\nexpect(() => verify(sig)).toThrow();")).toHaveLength(0);
  });

  it("enforces real Ed25519 helpers or verified negative-sig-test markers across .NET and TS tests", () => {
    const files = [
      ...walkFiles(path.join(REPO_ROOT, "server", "GdotChat.Tests"), (f) => f.endsWith("Tests.cs")),
      ...walkFiles(path.join(REPO_ROOT, "lib"), (f) => /\.test\.tsx?$/.test(f)),
      ...walkFiles(path.join(REPO_ROOT, "__tests__"), (f) => /\.test\.tsx?$/.test(f)),
      ...walkFiles(path.join(REPO_ROOT, "e2e"), (f) => /\.test\.tsx?$/.test(f)),
    ];
    const violations: FakeSigViolation[] = [];
    for (const full of files) {
      const rel = path.relative(REPO_ROOT, full).replace(/\\/g, "/");
      if (rel === "lib/security/no-fake-signatures-guard.test.ts") continue;
      violations.push(...scanTestSourceForFakeSigs(rel, readFileSync(full, "utf8")));
    }
    expect(violations, violations.map((v) => `${v.file}:${v.line} — ${v.reason} :: ${v.snippet}`).join("\n")).toEqual([]);
  });
});
