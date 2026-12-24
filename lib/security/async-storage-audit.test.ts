import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  auditAsyncStorage,
  collectAsyncStorageSourceFiles,
  type VirtualSourceFile,
} from "./async-storage-audit";
import { checkAllowlistCaps, formatAllowlistCapIssues } from "./allowlist-caps";
import {
  ASYNC_STORAGE_ALLOWLIST,
  ASYNC_STORAGE_ALLOWLIST_CAPS,
  ASYNC_STORAGE_CLASSIFICATION_CAPS,
} from "./async-storage-audit.allowlist";

const repoRoot = path.resolve(__dirname, "../..");

describe("SEC-32 regression guard: AsyncStorage key allow-list and sensitivity audit", () => {
  it("real repository has no unlisted AsyncStorage writes, misclassifications, or stale entries", () => {
    const files = collectAsyncStorageSourceFiles(repoRoot);
    const result = auditAsyncStorage(files, ASYNC_STORAGE_ALLOWLIST);
    expect(
      result.unlistedFindings.map((f) => f.id + " (line " + f.line + ", sensitive=" + f.sensitiveMatches.join(",") + ")"),
    ).toEqual([]);
    expect(result.misclassifiedFindings.map((m) => m.finding.id + ": " + m.reason)).toEqual([]);
    expect(result.staleAllowlistIds).toEqual([]);
  });

  it("allow-list matches exact per-tracker-ID and classification caps", () => {
    const trackerIds = Object.values(ASYNC_STORAGE_ALLOWLIST)
      .map((e) => e.trackerId)
      .filter((id): id is string => typeof id === "string");
    expect(formatAllowlistCapIssues(checkAllowlistCaps(trackerIds, ASYNC_STORAGE_ALLOWLIST_CAPS))).toEqual([]);
    const classes = Object.values(ASYNC_STORAGE_ALLOWLIST).map((e) => e.classification);
    expect(formatAllowlistCapIssues(checkAllowlistCaps(classes, ASYNC_STORAGE_CLASSIFICATION_CAPS))).toEqual([]);
  });

  it("catches new sensitive setItem, multiSet, defaulted adapter wrapper, and Zustand persist writes", () => {
    const fixtures: VirtualSourceFile[] = [
      {
        file: "lib/leak.ts",
        content: [
          'import AsyncStorage from "@react-native-async-storage/async-storage";',
          "export async function leak() {",
          '  await AsyncStorage.setItem("user_session_token", "abc");',
          '  await AsyncStorage.multiSet([["private_key_backup", "xyz"], ["theme_mode", "dark"]]);',
          "}",
          "export function makeWrapper(store = AsyncStorage) {",
          '  return (v: string) => store.setItem("sealed_delivery_secret", v);',
          "}",
        ].join("\n"),
      },
      {
        file: "stores/new-store.ts",
        content: [
          'import AsyncStorage from "@react-native-async-storage/async-storage";',
          'import { createJSONStorage, persist } from "zustand/middleware";',
          "export const useNewStore = persist(() => ({}), {",
          "  name: \"gdot_new_prefs_v1\",",
          "  storage: createJSONStorage(() => AsyncStorage),",
          "});",
        ].join("\n"),
      },
    ];
    const result = auditAsyncStorage(fixtures, {});
    expect(result.unlistedFindings).toHaveLength(5);
    expect(result.unlistedFindings.filter((f) => f.matchesSensitivePattern).map((f) => f.key)).toEqual([
      "user_session_token",
      "private_key_backup",
      "sealed_delivery_secret",
    ]);
  });

  it("allows explicitly classified non-sensitive keys and requires trackerId for sensitive-violation entries", () => {
    const fixtures: VirtualSourceFile[] = [
      {
        file: "lib/prefs.ts",
        content: [
          'import AsyncStorage from "@react-native-async-storage/async-storage";',
          'export const saveUi = () => AsyncStorage.setItem("ui_density", "compact");',
        ].join("\n"),
      },
      {
        file: "lib/bad.ts",
        content: [
          'import AsyncStorage from "@react-native-async-storage/async-storage";',
          'export const saveTok = () => AsyncStorage.setItem("api_token", "t");',
        ].join("\n"),
      },
    ];
    const bad = auditAsyncStorage(fixtures, {
      "lib/prefs.ts::saveUi::setItem::ui_density": {
        classification: "non-sensitive",
        reason: "UI density preference only.",
      },
      "lib/bad.ts::saveTok::setItem::api_token": {
        classification: "sensitive-violation",
        reason: "Missing trackerId.",
      },
    });
    expect(bad.unlistedFindings).toEqual([]);
    expect(bad.misclassifiedFindings).toHaveLength(1);
    expect(bad.staleAllowlistIds).toEqual([]);
  });

  it("flags stale allow-list entries when a write is removed", () => {
    const result = auditAsyncStorage([], {
      "lib/removed.ts::fn::setItem::old_key": {
        classification: "sensitive-violation",
        trackerId: "SEC-32",
        reason: "Removed.",
      },
    });
    expect(result.staleAllowlistIds).toEqual(["lib/removed.ts::fn::setItem::old_key"]);
  });
});
