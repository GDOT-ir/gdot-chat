import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export type GuardViolation = {
  file: string;
  rule: string;
  detail: string;
};

/**
 * SEC-71 ratchet guard: ensures group titles are never written in plaintext
 * to EncryptedMetadata on the client or accepted/stored on home or peer servers.
 */
export function scanGroupMetadataPlaintext(repoRoot: string): GuardViolation[] {
  const violations: GuardViolation[] = [];

  const checkFile = (rel: string, fn: (src: string) => void) => {
    const abs = path.join(repoRoot, rel);
    if (!existsSync(abs)) {
      violations.push({ file: rel, rule: "missing-file", detail: `Expected file missing: ${rel}` });
      return;
    }
    fn(readFileSync(abs, "utf8"));
  };

  checkFile("app/CreateGroup.tsx", (src) => {
    if (/JSON\.stringify\(\s*\{\s*name\s*:/.test(src)) {
      violations.push({
        file: "app/CreateGroup.tsx",
        rule: "client-plaintext-metadata",
        detail: "CreateGroup.tsx must not JSON-encode group name into encryptedMetadataBase64.",
      });
    }
    if (!/encryptedMetadataBase64\s*:\s*null\b/.test(src)) {
      violations.push({
        file: "app/CreateGroup.tsx",
        rule: "client-null-metadata",
        detail: "CreateGroup.tsx must pass encryptedMetadataBase64: null.",
      });
    }
  });

  checkFile("lib/session/group-sync-service.ts", (src) => {
    if (/resolvedSummary\?\.encryptedMetadataBase64/.test(src)) {
      violations.push({
        file: "lib/session/group-sync-service.ts",
        rule: "sync-stores-server-metadata",
        detail: "GroupSyncService must not store server encryptedMetadataBase64 locally.",
      });
    }
    if (!/isProtectedUsernameSource/.test(src)) {
      violations.push({
        file: "lib/session/group-sync-service.ts",
        rule: "sync-protects-e2e-usernames",
        detail: "GroupSyncService must preserve protected E2EE member usernames against downgrade.",
      });
    }
  });

  const serverWriteFiles = [
    "server/GdotChat.Application/Services/GroupService.cs",
    "server/GdotChat.Api/Controllers/FederationProxyController.cs",
    "server/GdotChat.Api/Controllers/S2SFederationController.cs",
  ];
  for (const rel of serverWriteFiles) {
    checkFile(rel, (src) => {
      if (!/GroupMetadataGuard\.(EnsureEmpty|IsEmpty)/.test(src)) {
        violations.push({
          file: rel,
          rule: "server-metadata-guard",
          detail: `${rel} must enforce GroupMetadataGuard.`,
        });
      }
      if (/Convert\.FromBase64String\(\s*request\.EncryptedMetadataBase64\s*\)|DtoMapper\.FromBase64\(\s*request\.EncryptedMetadataBase64\s*\)/.test(src)) {
        violations.push({
          file: rel,
          rule: "server-decodes-metadata",
          detail: `${rel} must not decode/persist request.EncryptedMetadataBase64.`,
        });
      }
    });
  }

  return violations;
}
