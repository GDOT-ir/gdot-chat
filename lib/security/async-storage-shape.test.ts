import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { SENSITIVE_PATTERN } from "./async-storage-audit";
import { ASYNC_STORAGE_ALLOWLIST } from "./async-storage-audit.allowlist";

const repoRoot = path.resolve(__dirname, "..", "..");

// Identifier / telemetry-credential field check in addition to SENSITIVE_PATTERN.
const IDENTIFIER_OR_CRED_FIELD_RE =
  /(?:userId|deviceId|peerId|email|phone|token|secret|passphrase|privateKey|dsn|apiKey|sessionId|auth)/i;

interface ShapeCheckSpec {
  allowlistId: string;
  sourceFile: string;
  extractSnippet: (src: string) => string;
}

const NON_SENSITIVE_SPECS: readonly ShapeCheckSpec[] = [
  {
    allowlistId: "lib/storage/profile-prefs-storage.ts::setItem::setItem::resolveProfilePrefName(name)",
    sourceFile: "lib/storage/profile-prefs-storage.ts",
    extractSnippet: (src) => src.match(/PROFILE_PREF_KEYS\s*=\s*Object\.freeze\(\{([\s\S]{0,200})\}\)/)?.[1] ?? "",
  },
  {
    allowlistId: "lib/push/push-transport.ts::PushFallbackController.migrateLegacyModeOnce::setItem::this.storageKey",
    sourceFile: "lib/push/push-transport.ts",
    extractSnippet: (src) => src.match(/type PushMode\s*=[^;]+;/)?.[0] ?? "",
  },
  {
    allowlistId: "lib/push/push-transport.ts::PushFallbackController.setMode::setItem::this.storageKey",
    sourceFile: "lib/push/push-transport.ts",
    extractSnippet: (src) => src.match(/type PushMode\s*=[^;]+;/)?.[0] ?? "",
  },
  {
    allowlistId: "stores/input-store.ts::useInputStore::zustand-persist::PROFILE_PREF_KEYS.composer",
    sourceFile: "stores/input-store.ts",
    extractSnippet: (src) => src.match(/partialize:[\s\S]{0,200}\}\),?/)?.[0] ?? "",
  },
  {
    allowlistId: "stores/media-store.ts::useMediaStore::zustand-persist::PROFILE_PREF_KEYS.media",
    sourceFile: "stores/media-store.ts",
    extractSnippet: (src) => src.match(/autoDownloadPolicy:[\s\S]{0,220}setAutoDownloadPolicy/)?.[0] ?? "",
  },
  {
    allowlistId: "stores/settings-store.ts::useSettingsStore::zustand-persist::PROFILE_PREF_KEYS.settings",
    sourceFile: "stores/settings-store.ts",
    extractSnippet: (src) => src.match(/partialize:[\s\S]{0,360}\}\),?/)?.[0] ?? "",
  },
  {
    allowlistId: "stores/theme-store.ts::useThemeStore::zustand-persist::PROFILE_PREF_KEYS.theme",
    sourceFile: "stores/theme-store.ts",
    extractSnippet: (src) => src.match(/partialize:[\s\S]{0,200}\}\),?/)?.[0] ?? "",
  },
  {
    allowlistId: 'lib/identity/group-catchup-marker.ts::groupCatchUpMarker.mark::setItem::activeNames().asyncPrefix("gdot.link.groupsCaughtUp.")+deviceId.toLowerCase()',
    sourceFile: "lib/identity/group-catchup-marker.ts",
    extractSnippet: (src) => src.match(/setItem\([^)]+\)/)?.[0] ?? "",
  },
];

describe("Scope B: AsyncStorage non-sensitive value-shape verification", () => {
  it("covers every non-sensitive entry in ASYNC_STORAGE_ALLOWLIST", () => {
    const allowNonSensitive = Object.entries(ASYNC_STORAGE_ALLOWLIST)
      .filter(([, v]) => v.classification === "non-sensitive")
      .map(([k]) => k)
      .sort();
    const covered = NON_SENSITIVE_SPECS.map((s) => s.allowlistId).sort();
    expect(covered).toEqual(allowNonSensitive);
  });

  it("no non-sensitive AsyncStorage entry persists identifiers, tokens, keys, or DSNs in its value shape", () => {
    const failures: string[] = [];
    for (const spec of NON_SENSITIVE_SPECS) {
      const src = readFileSync(path.join(repoRoot, spec.sourceFile), "utf8");
      const snippet = spec.extractSnippet(src);
      if (!snippet) {
        failures.push(spec.allowlistId + ": could not extract stored value shape from " + spec.sourceFile);
        continue;
      }
      const sensMatch = snippet.match(SENSITIVE_PATTERN);
      const idMatch = snippet.match(IDENTIFIER_OR_CRED_FIELD_RE);
      if (sensMatch || idMatch) {
        const hit = [sensMatch?.[0], idMatch?.[0]].filter(Boolean).join(", ");
        failures.push(
          "  " + spec.allowlistId + " (" + spec.sourceFile + "): matched [" + hit + "] in value shape -> " + snippet.replace(/\s+/g, " ").trim(),
        );
      }
    }
    expect(
      failures,
      "Non-sensitive AsyncStorage entries whose stored value shape contains identifiers/tokens/keys/DSNs:\n" + failures.join("\n"),
    ).toEqual([]);
  });
});

