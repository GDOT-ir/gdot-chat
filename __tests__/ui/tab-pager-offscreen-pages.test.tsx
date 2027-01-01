/**
 * The bottom tabs are a swipeable pager (expo-router TopTabs -> react-native-tab-view ->
 * react-native-pager-view). On Android the pager keeps only 1 page on each side of the current
 * tab by default. A tab two or more pages away (Settings seen from Chats) is disposed, and its
 * empty native page container was left laid out full-screen on top of Chats, swallowing taps on
 * Chats content such as Create Group. patches/react-native-tab-view+4.3.4.patch keeps every tab
 * page composed, so no tab is disposed while another tab is shown.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import tabViewPackage from "react-native-tab-view/package.json";

const root = join(__dirname, "..", "..");
const read = (relative: string) => readFileSync(join(root, relative), "utf8");

describe("tab pager keeps every tab page composed", () => {
  const layout = read("app/(tabs)/_layout.tsx");
  const tabCount = (layout.match(/<TopTabs\.Screen\b/g) ?? []).length;

  it("has the swipeable tab layout this guard is about", () => {
    expect(tabCount).toBeGreaterThanOrEqual(2);
    expect(layout).toContain("expo-router/js-top-tabs");
  });

  it("keeps at least every other tab composed around the current tab", () => {
    const adapter = read("node_modules/react-native-tab-view/lib/module/PagerViewAdapter.js");
    const match = adapter.match(/offscreenPageLimit:\s*(\d+)/);
    expect(match).not.toBeNull();
    // Distance between the first and last tab is tabCount - 1.
    expect(Number(match![1])).toBeGreaterThanOrEqual(tabCount - 1);
  });

  it("ships the change as a patch-package patch for the installed version", () => {
    const patch = read(`patches/react-native-tab-view+${tabViewPackage.version}.patch`);
    expect(patch).toMatch(/^\+\s*offscreenPageLimit:\s*\d+,/m);
  });
});
