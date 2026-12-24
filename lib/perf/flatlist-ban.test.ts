import path from "node:path";
import { describe, expect, it } from "vitest";
import { checkAllowlistCaps, formatAllowlistCapIssues } from "@/lib/security/allowlist-caps";
import {
  groupUsagesByFileAndComponent,
  scanRepoForBannedLists,
  scanSourceForBannedLists,
} from "./flatlist-ban";
import { FLATLIST_ALLOWLIST, FLATLIST_ALLOWLIST_CAPS } from "./flatlist-ban.allowlist";

const repoRoot = path.resolve(__dirname, "..", "..");

describe("FlatList ban guard (PERF-25)", () => {
  it("detects named, aliased, namespace, SectionList, VirtualizedList, and require usages", () => {
    const named = scanSourceForBannedLists(
      `import { FlatList } from "react-native"; export const A = () => <FlatList data={[]} renderItem={() => null} />;`,
      "app/a.tsx",
    );
    expect(named.map((u) => `${u.kind}:${u.component}`)).toEqual(["import:FlatList", "jsx:FlatList"]);

    const aliased = scanSourceForBannedLists(
      `import { FlatList as RNList } from "react-native"; export const A = () => <RNList data={[]} renderItem={() => null} />;`,
      "app/b.tsx",
    );
    expect(aliased.map((u) => `${u.kind}:${u.component}`)).toEqual(["import:FlatList", "jsx:FlatList"]);

    const ns = scanSourceForBannedLists(
      `import * as RN from "react-native"; export const A = () => <RN.SectionList sections={[]} renderItem={() => null} />; export const B = RN.VirtualizedList;`,
      "app/c.tsx",
    );
    expect(ns.map((u) => `${u.kind}:${u.component}`)).toEqual(["jsx:SectionList", "member:VirtualizedList"]);

    const cjs = scanSourceForBannedLists(
      `const { FlatList } = require("react-native"); export const X = require("react-native").SectionList; export const A = () => <FlatList />;`,
      "app/d.tsx",
    );
    expect(cjs.map((u) => `${u.kind}:${u.component}`)).toEqual([
      "import:FlatList",
      "member:SectionList",
      "jsx:FlatList",
    ]);
  });

  it("ignores FlashList, type-only imports, comments, strings, and other packages", () => {
    const clean = `
      import { FlashList } from "@shopify/flash-list";
      import type { FlatList as FlatListType } from "react-native";
      import { FlatList } from "some-other-lib";
      // import { SectionList } from "react-native";
      export const note = "Avoid FlatList and VirtualizedList";
      export const ok = (_ref?: FlatListType<string>) => <FlashList data={[]} renderItem={() => null} />;
    `;
    expect(scanSourceForBannedLists(clean, "app/clean.tsx")).toEqual([]);
  });

  it("enforces bidirectional ratchet and per-tracker-ID caps on app/ and components/", () => {
    const usages = scanRepoForBannedLists(repoRoot, ["app", "components"]);
    const grouped = groupUsagesByFileAndComponent(usages);
    const actualKeys = [...grouped.keys()].sort();
    const allowKeys = Object.keys(FLATLIST_ALLOWLIST).sort();

    const unexpected = actualKeys.filter((k) => !(k in FLATLIST_ALLOWLIST));
    const stale = allowKeys.filter((k) => !grouped.has(k));

    expect(
      unexpected,
      `New banned react-native list component(s) found (use FlashList v2): ${unexpected.join(", ")}`,
    ).toEqual([]);
    expect(
      stale,
      `Stale FlatList allow-list entries (remove and lower cap): ${stale.join(", ")}`,
    ).toEqual([]);

    const capResult = checkAllowlistCaps(
      Object.values(FLATLIST_ALLOWLIST).map((e) => e.trackerId),
      FLATLIST_ALLOWLIST_CAPS,
    );
    expect(formatAllowlistCapIssues(capResult)).toEqual([]);
  });

  it("fails ratchet helper on over-cap, under-cap, uncapped, and stale caps", () => {
    expect(checkAllowlistCaps(["PERF-25", "PERF-25"], { "PERF-25": 2 }).ok).toBe(true);
    expect(checkAllowlistCaps(["PERF-25", "PERF-25", "PERF-25"], { "PERF-25": 2 }).overCap).toEqual([
      "PERF-25: actual=3 > cap=2",
    ]);
    expect(checkAllowlistCaps(["PERF-25"], { "PERF-25": 2 }).underCap).toEqual([
      "PERF-25: actual=1 < cap=2 (lower the cap)",
    ]);
    const mix = checkAllowlistCaps(["PERF-NEW"], { "PERF-OLD": 1 });
    expect(mix.uncappedTrackerIds).toEqual(["PERF-NEW (actual=1)"]);
    expect(mix.staleCapIds).toEqual(["PERF-OLD: cap=1 has 0 entries (remove stale cap)"]);
  });
});
