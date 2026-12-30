#!/usr/bin/env node
// GDOT custom security regression gate (local + CI).
// Runs static repo/invariant checks, targeted Vitest security tests, and targeted .NET security tests.
// Usage: node scripts/security-check.mjs [--skip-dotnet] [--skip-vitest] [--static-only] [--json]

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_REPO_ROOT = path.resolve(__dirname, "..");

export const ALLOW_ANONYMOUS_CONTROLLER_ALLOWLIST = Object.freeze({
  ServerInfoController: "Public server metadata / discovery endpoint.",
  WellKnownFederationController: "Public federation discovery document (/.well-known).",
  UpdatesController: "Self-hosted signed APK manifest/binary endpoint (exempt from 426 gate).",
  TestHooksController: "Returns 404 unless ASPNETCORE_ENVIRONMENT=Testing AND GDOT_TEST_HOOKS=1.",
  S2SFederationController: "Authenticated by S2SAuthFilter (Ed25519 request signature + timestamp).",
});

export const REQUIRED_CONTROLLER_FILTERS = Object.freeze({
  S2SFederationController: "S2SAuthFilter",
});

export const VITEST_SECURITY_SUITES = Object.freeze([
  "lib/servers/tls-pinning-ios-parity.test.ts",
  "lib/servers/pin-rotation.test.ts",
  "lib/db/kek-manager-native-vault.test.ts",
  "lib/db/database-native-vault.test.ts",
  "lib/session/auth-store-native-vault.test.ts",
  "lib/crypto/pin-kek.test.ts",
  "lib/crypto/pin-lockout.test.ts",
  "lib/crypto/no-legacy-signal-in-prod.test.ts",
  "lib/crypto/sealed-sender.test.ts",
  "lib/crypto/sender-keys.test.ts",
  "lib/session/libsignal-cutover.test.ts",
  "lib/intranet/outbound-audit.test.ts",
  "lib/intranet/ios-permissions-plugin.test.ts",
  "lib/deploy/compose-secrets.test.ts",
  "lib/deploy/dependency-pins.test.ts",
  "lib/deploy/docker-image-pins.test.ts",
  "lib/deploy/dependabot-coverage.test.ts",
  "lib/security/keychain-accessibility.test.ts",
  "lib/security/async-storage-audit.test.ts",
  "lib/security/allowlist-caps.test.ts",
  "lib/security/tracker-guard-field.test.ts",
  "lib/security/ios-privacy-manifest.test.ts",
  "lib/security/legal-screens.test.ts",
  "lib/security/deep-link-gate.test.ts",
  "lib/app-gate/server-min-version.test.ts",
  "lib/media/sanitize/sanitize.test.ts",
  "lib/push/push-transport.test.ts",
  "lib/test/release-hardening.test.ts",
  "lib/test/ci-workflows.test.ts",
  "lib/test/security-ci.test.ts",
  "lib/security/native-network-guards.test.ts",
  "lib/security/room-component-parity.test.ts",
  "lib/security/ci-strictness-guards.test.ts",
  "lib/security/async-storage-shape.test.ts",
  "lib/security/group-metadata-plaintext-guard.test.ts",
  "lib/security/layout-routes-guard.test.ts",
  "lib/security/process-docs-checklist.test.ts",
  "lib/security/no-fake-signatures-guard.test.ts",
  "lib/security/no-trigger-disable-guard.test.ts",
  "lib/security/no-sealed-identified-fallback-guard.test.ts",
  "lib/security/no-console-guard.test.ts",
  "lib/security/keyboard-privacy-guard.test.ts",
  "lib/security/ios-file-protection-guard.test.ts",
  "lib/security/profile-prefs-isolation-guard.test.ts",
  "lib/security/no-auth-header-anonymous-flows-guard.test.ts",
  "lib/security/media-nonce-uniqueness-guard.test.ts",
  "lib/security/api-client-path-prefix-guard.test.ts",
  "lib/security/expo-file-system-cast-guard.test.ts",
  "lib/security/jargon-guard.test.ts",
  "lib/i18n/i18n-parity.test.ts",
  "lib/security/raw-ui-string-guard.test.ts",
  "lib/security/local-module-gradle-guard.test.ts",
  "lib/media/auto-download-policy.test.ts",
]);

export const DOTNET_SECURITY_FILTER = [
  "FullyQualifiedName~SecurityHeadersTests",
  "FullyQualifiedName~IpPartitionKeyHasherAndConfiguratorTests",
  "FullyQualifiedName~ForwardedHeadersIntegrationTests",
  "FullyQualifiedName~S2SAuthAndSecurityTests",
  "FullyQualifiedName~S2SAuthFilterBufferingTests",
  "FullyQualifiedName~SsrfConnectCallbackTests",
  "FullyQualifiedName~FederationProxyHardeningTests",
  "FullyQualifiedName~FederationDevicePeerRateLimiterUnitTests",
  "FullyQualifiedName~KtLogTests",
  "FullyQualifiedName~KtSigningKeyResolverTests",
  "FullyQualifiedName~KtVectorTests",
  "FullyQualifiedName~KtWitnessTests",
  "FullyQualifiedName~AuthFlowTests",
  "FullyQualifiedName~ChallengeAuthTests",
  "FullyQualifiedName~ClientMinVersionFloorTests",
  "FullyQualifiedName~JwtScopeTests",
  "FullyQualifiedName~JwtSigningKeyResolverTests",
  "FullyQualifiedName~PreKeyBundleRateLimitTests",
  "FullyQualifiedName~BoundedSecurityRateLimitersTests",
  "FullyQualifiedName~PushHardeningTests",
  "FullyQualifiedName~RateLimitPartitionTests",
  "FullyQualifiedName~RefreshRateLimitTests",
  "FullyQualifiedName~RefreshSecurityTests",
  "FullyQualifiedName~RefreshSuccessorProtectorTests",
  "FullyQualifiedName~RevokeRecoveryTests",
  "FullyQualifiedName~SealedSenderTests",
  "FullyQualifiedName~SecretsConfigTests",
  "FullyQualifiedName~SecurityAndPurgeHardeningTests",
  "FullyQualifiedName~ServerInfoAndTlsTests",
  "FullyQualifiedName~SplitScopeTokenTests",
  "FullyQualifiedName~UpdatesAndPushTests",
  "FullyQualifiedName~WriteEndpointLimitsTests",
  "FullyQualifiedName~EndpointSecurityGuardsTests",
  "FullyQualifiedName~AccountDeletionCoverageTests",
  "FullyQualifiedName~CrossUserAccessMatrixTests",
  "FullyQualifiedName~RegexSafetyGuardsTests",
  "FullyQualifiedName~OutboundHttpGuardsTests",
  "FullyQualifiedName~AllowlistReasonVerificationTests",
  "FullyQualifiedName~AccountDeletionSec22VerificationTests",
  "FullyQualifiedName~InboundCountCapGuardTests",
  "FullyQualifiedName~TrustBoundaryContractGuardTests",
  "FullyQualifiedName~RoguePeerFederationHarnessTests",
  "FullyQualifiedName~GroupMembershipFuzzTests",
  "FullyQualifiedName~FederatedGroupSyncSec72To78Tests",
  "FullyQualifiedName~FederatedGroupMessagingSec74To77Tests",
].join("|");

const SENSITIVE_PATH_RE = /(^|\/)\.env($|\.(?!example$))|\.(jks|keystore|p12|pfx|pem|key)$/i;
const SAFE_EXAMPLE_ENV_RE = /(^|\/)\.env(?:\.prod)?\.example$/i;

export function parseArgs(argv) {
  const flags = new Set(argv);
  const staticOnly = flags.has("--static-only");
  return {
    json: flags.has("--json"),
    skipVitest: staticOnly || flags.has("--skip-vitest"),
    skipDotnet: staticOnly || flags.has("--skip-dotnet"),
  };
}

export function auditTrackedFiles(trackedPaths) {
  const issues = [];
  for (const rel of trackedPaths) {
    const normalized = rel.replace(/\\/g, "/");
    if (SAFE_EXAMPLE_ENV_RE.test(normalized)) continue;
    if (SENSITIVE_PATH_RE.test(normalized)) {
      issues.push(`Sensitive file tracked in git: ${normalized}`);
    }
  }
  return issues;
}

function walkFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (["node_modules", "build", "dist", ".gradle", "vendor-m2", "Pods", "Frameworks"].includes(entry.name)) {
        continue;
      }
      walkFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

export function auditMobileTransportAndBackup(repoRoot) {
  const issues = [];
  const targets = ["plugins", "modules"];
  const textExts = new Set([".js", ".jsx", ".ts", ".tsx", ".xml", ".plist", ".kt", ".swift", ".java"]);

  for (const dirName of targets) {
    for (const full of walkFiles(path.join(repoRoot, dirName))) {
      const rel = path.relative(repoRoot, full).replace(/\\/g, "/");
      if (rel.includes(".test.") || rel.includes("/ios-smoke/") || rel.includes("/test/")) continue;
      if (!textExts.has(path.extname(full))) continue;
      const content = readFileSync(full, "utf8");
      if (/android:allowBackup\s*=\s*["']true["']/.test(content)) {
        issues.push(`${rel}: contains android:allowBackup="true"`);
      }
      if (/NSAllowsArbitraryLoads/.test(content)) {
        issues.push(`${rel}: contains NSAllowsArbitraryLoads`);
      }
    }
  }

  const androidManifest = path.join(repoRoot, "android/app/src/main/AndroidManifest.xml");
  if (existsSync(androidManifest)) {
    const xml = readFileSync(androidManifest, "utf8");
    if (/android:allowBackup\s*=\s*["']true["']/.test(xml)) {
      issues.push("android/app/src/main/AndroidManifest.xml: contains android:allowBackup=\"true\"");
    }
  }

  return issues;
}

export function auditLibsignalManifest(manifestPath, expectedMinEntries = 6) {
  if (!existsSync(manifestPath)) {
    return [`Missing libsignal checksum manifest: ${manifestPath}`];
  }
  const issues = [];
  const lines = readFileSync(manifestPath, "utf8").split(/\r?\n/);
  let count = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split(/\s+/);
    if (parts.length !== 2 || !/^[a-f0-9]{64}$/.test(parts[0])) {
      issues.push(`Invalid SHA-256 manifest line: ${line}`);
      continue;
    }
    count += 1;
  }
  if (count < expectedMinEntries) {
    issues.push(`Expected at least ${expectedMinEntries} libsignal checksum entries, found ${count}`);
  }
  return issues;
}

export function auditControllerSource(fileName, source) {
  const issues = [];
  const clsMatch = source.match(/\bpublic\s+(?:sealed\s+)?(?:partial\s+)?class\s+(\w+)/);
  if (!clsMatch) {
    issues.push(`${fileName}: could not locate public controller class declaration`);
    return issues;
  }
  const className = clsMatch[1];
  const header = source.slice(0, clsMatch.index);
  const body = source.slice(clsMatch.index);

  const hasClassAuthorize = /\[Authorize\b/.test(header);
  const hasClassAllowAnon = /\[AllowAnonymous\b/.test(header);

  const requiredFilter = REQUIRED_CONTROLLER_FILTERS[className];
  if (requiredFilter && !header.includes(requiredFilter)) {
    issues.push(`${fileName} (${className}): missing required filter ${requiredFilter}`);
  }

  if (hasClassAllowAnon) {
    if (!(className in ALLOW_ANONYMOUS_CONTROLLER_ALLOWLIST)) {
      issues.push(`${fileName} (${className}): class-level [AllowAnonymous] is not on ALLOW_ANONYMOUS_CONTROLLER_ALLOWLIST`);
    }
    return issues;
  }

  if (hasClassAuthorize) {
    return issues;
  }

  // Mixed-auth controller: every [HttpGet/Post/Put/Delete/Patch] action must declare
  // [Authorize], [RequireActiveDevice], or [AllowAnonymous] in its attribute block.
  const lines = body.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*\[Http(?:Get|Post|Put|Delete|Patch)\b/.test(lines[i])) {
      let start = i;
      while (start > 0 && (/^\s*\[/.test(lines[start - 1]) || lines[start - 1].trim() === "")) {
        if (lines[start - 1].trim() === "") break;
        start -= 1;
      }
      let end = i;
      while (end < lines.length - 1 && /^\s*\[/.test(lines[end + 1])) {
        end += 1;
      }
      const attrBlock = lines.slice(start, end + 1).join("\n");
      const hasAuthAttr = /\[(?:Authorize|RequireActiveDevice|AllowAnonymous)\b/.test(attrBlock);
      if (!hasAuthAttr) {
        const sig = (lines[end + 1] ?? "").trim();
        issues.push(`${fileName} (${className}): action near line ${i + 1} (${sig || "unknown"}) lacks [Authorize]/[RequireActiveDevice]/[AllowAnonymous]`);
      }
    }
  }

  return issues;
}

export function auditControllers(repoRoot) {
  const controllersDir = path.join(repoRoot, "server/GdotChat.Api/Controllers");
  if (!existsSync(controllersDir)) {
    return ["Missing server/GdotChat.Api/Controllers directory"];
  }
  const issues = [];
  const files = readdirSync(controllersDir)
    .filter((f) => f.endsWith(".cs"))
    .sort();
  for (const file of files) {
    const src = readFileSync(path.join(controllersDir, file), "utf8");
    issues.push(...auditControllerSource(file, src));
  }
  return issues;
}

function runCommand(cmd, args, cwd, label) {
  const result = spawnSync(cmd, args, { cwd, stdio: "inherit", env: process.env });
  return {
    name: label,
    ok: result.status === 0,
    exitCode: result.status ?? 1,
  };
}

function runQuiet(cmd, args, cwd, label) {
  const result = spawnSync(cmd, args, { cwd, encoding: "utf8", env: process.env });
  return {
    name: label,
    ok: result.status === 0,
    exitCode: result.status ?? 1,
    outputTail: ((result.stdout || "") + (result.stderr || "")).slice(-2000),
  };
}

export function main(argv = process.argv.slice(2), repoRoot = DEFAULT_REPO_ROOT) {
  const opts = parseArgs(argv);
  const checks = [];

  // 1. Tracked sensitive files
  let trackedIssues = [];
  try {
    const tracked = execFileSync("git", ["ls-files"], { cwd: repoRoot, encoding: "utf8" })
      .split(/\r?\n/)
      .filter(Boolean);
    trackedIssues = auditTrackedFiles(tracked);
  } catch (err) {
    trackedIssues = [`Failed to inspect git ls-files: ${err instanceof Error ? err.message : String(err)}`];
  }
  checks.push({ name: "git-tracked-secrets", ok: trackedIssues.length === 0, issues: trackedIssues });

  // 2. Mobile backup / ATS hygiene
  const mobileIssues = auditMobileTransportAndBackup(repoRoot);
  checks.push({ name: "mobile-backup-and-ats", ok: mobileIssues.length === 0, issues: mobileIssues });

  // 3. LibSignal checksum manifest integrity (+ full hash verify when vendor-m2 exists)
  const manifestPath = path.join(repoRoot, "tools/build/libsignal-0.109.3.sha256");
  const manifestIssues = auditLibsignalManifest(manifestPath);
  const vendorM2 = path.join(repoRoot, "modules/gdot-libsignal/android/vendor-m2");
  if (manifestIssues.length === 0 && existsSync(vendorM2)) {
    const verifyScript = path.join(repoRoot, "tools/build/verify-libsignal-hashes.sh");
    const res = spawnSync("bash", [verifyScript], { cwd: repoRoot, encoding: "utf8" });
    if (res.status !== 0) {
      manifestIssues.push(`verify-libsignal-hashes.sh failed: ${(res.stderr || res.stdout || "").trim()}`);
    }
  }
  checks.push({ name: "libsignal-checksum-manifest", ok: manifestIssues.length === 0, issues: manifestIssues });

  // 4. .NET controller authorization audit
  const controllerIssues = auditControllers(repoRoot);
  checks.push({ name: "dotnet-controller-auth-audit", ok: controllerIssues.length === 0, issues: controllerIssues });

  if (!opts.json) {
    console.log("=== GDOT Security Gate: Static Checks ===");
    for (const c of checks) {
      console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.name}`);
      for (const issue of c.issues) console.log(`      - ${issue}`);
    }
  }

  // 5. Targeted Vitest security regression suite
  if (!opts.skipVitest) {
    const existingSuites = VITEST_SECURITY_SUITES.filter((s) => existsSync(path.join(repoRoot, s)));
    const args = ["vitest", "run", ...existingSuites];
    if (!opts.json) console.log(`\n=== GDOT Security Gate: Vitest (${existingSuites.length} suites) ===`);
    const r = opts.json
      ? runQuiet("npx", args, repoRoot, "vitest-security-suites")
      : runCommand("npx", args, repoRoot, "vitest-security-suites");
    checks.push({ ...r, issues: r.ok ? [] : [`vitest exited with ${r.exitCode}`] });
  }

  // 6. Targeted .NET security regression suite
  if (!opts.skipDotnet) {
    const assetsPath = path.join(repoRoot, "server/GdotChat.Tests/obj/project.assets.json");
    const args = ["test", "server/GdotChat.Tests/GdotChat.Tests.csproj"];
    if (existsSync(assetsPath)) args.push("--no-restore");
    args.push("--filter", DOTNET_SECURITY_FILTER);
    if (!opts.json) console.log("\n=== GDOT Security Gate: .NET Security Tests ===");
    const r = opts.json
      ? runQuiet("dotnet", args, repoRoot, "dotnet-security-tests")
      : runCommand("dotnet", args, repoRoot, "dotnet-security-tests");
    checks.push({ ...r, issues: r.ok ? [] : [`dotnet test exited with ${r.exitCode}`] });
  }

  const passed = checks.every((c) => c.ok);
  if (opts.json) {
    console.log(JSON.stringify({ ok: passed, checks }, null, 2));
  } else {
    console.log(`\n=== GDOT Security Gate: ${passed ? "ALL PASSED" : "FAILED"} (${checks.filter((c) => c.ok).length}/${checks.length}) ===`);
  }
  return passed ? 0 : 1;
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isDirectRun) {
  process.exit(main());
}
