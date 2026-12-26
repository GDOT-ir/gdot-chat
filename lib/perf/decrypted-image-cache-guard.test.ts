import path from "node:path";
import { describe, expect, it } from "vitest";
import { checkAllowlistCaps, formatAllowlistCapIssues } from "@/lib/security/allowlist-caps";
import {
  IMAGE_CACHE_ALLOWLIST,
  IMAGE_CACHE_ALLOWLIST_CAPS,
  scanRepoImageCaching,
  scanSourceForImageCaching,
} from "./decrypted-image-cache-guard";

const repoRoot = path.resolve(__dirname, "..", "..");

describe("decrypted image caching guard (PERF-33)", () => {
  it("synthetic positive fixtures accept expo-image with memory or none cachePolicy", () => {
    const okMem = `
      import { Image } from "expo-image";
      export const Bubble = ({ uri }: { uri: string }) => (
        <Image source={{ uri }} cachePolicy="memory" />
      );
    `;
    expect(scanSourceForImageCaching("components/image-ok.tsx", okMem)).toEqual([]);

    const okNone = `
      import { Image as ExpoImage } from "expo-image";
      export const Viewer = ({ uri }: { uri: string }) => (
        <ExpoImage source={{ uri }} cachePolicy={"none"} />
      );
    `;
    expect(scanSourceForImageCaching("components/media-viewer.tsx", okNone)).toEqual([]);

    const okTypeOnly = `
      import type { Image, ImageSourcePropType } from "react-native";
      export const Helper = (_x?: ImageSourcePropType, _r?: Image) => null;
    `;
    expect(scanSourceForImageCaching("components/image-types.tsx", okTypeOnly)).toEqual([]);
  });

  it("synthetic negative fixtures catch react-native Image, disk cachePolicy, and missing cachePolicy", () => {
    const badRn = `
      import { Image, View } from "react-native";
      export const Bad = ({ uri }: { uri: string }) => <View><Image source={{ uri }} /></View>;
    `;
    expect(scanSourceForImageCaching("components/image-bad.tsx", badRn).map((v) => v.kind))
      .toEqual(["rn-image-import"]);

    const badDisk = `
      import { Image } from "expo-image";
      export const BadDisk = ({ uri }: { uri: string }) => (
        <Image source={{ uri }} cachePolicy="disk" />
      );
    `;
    expect(scanSourceForImageCaching("components/attachment-preview.tsx", badDisk).map((v) => v.kind))
      .toEqual(["expo-image-disk-cache-policy"]);

    const badMissing = `
      import { Image } from "expo-image";
      export const BadMissing = ({ uri }: { uri: string }) => (
        <Image source={{ uri }} />
      );
    `;
    expect(scanSourceForImageCaching("components/image-missing.tsx", badMissing).map((v) => v.kind))
      .toEqual(["expo-image-missing-cache-policy"]);
  });

  it("allow-list caps match reviewed non-PERF-33 entries", () => {
    const capResult = checkAllowlistCaps(
      Object.values(IMAGE_CACHE_ALLOWLIST).map((e) => e.category),
      IMAGE_CACHE_ALLOWLIST_CAPS,
    );
    expect(formatAllowlistCapIssues(capResult)).toEqual([]);
  });

  it("media/image components use expo-image with memory/none caching (catches PERF-33)", () => {
    const violations = scanRepoImageCaching(repoRoot);
    const byFile = new Set(violations.map((v) => v.file));
    const stale = Object.keys(IMAGE_CACHE_ALLOWLIST).filter((f) => !byFile.has(f)).sort();
    expect(stale, "Stale image-cache allow-list entries: " + stale.join(", ")).toEqual([]);

    const unallowlisted = violations.filter((v) => !(v.file in IMAGE_CACHE_ALLOWLIST));
    const formatted = unallowlisted.map(
      (v) => "  [" + (v.findingId ?? v.kind) + "] " + v.file + ":" + v.line + " (" + v.kind + ": " + v.snippet + ")\n    Fix: " + v.fixHint,
    );
    expect(
      unallowlisted,
      "Unsafe image rendering / disk-cache risk detected:\n" + formatted.join("\n"),
    ).toEqual([]);
  });
});

