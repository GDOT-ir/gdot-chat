import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { checkAllowlistCaps, formatAllowlistCapIssues } from "./allowlist-caps";
import {
  diffRoomComponents,
  diffRoomFiles,
  ROOM_PARITY_ALLOWLIST,
  ROOM_PARITY_ALLOWLIST_CAPS,
} from "./room-component-parity";

const repoRoot = path.resolve(__dirname, "..", "..");

describe("1:1 vs group room component parity guard (FEAT-34)", () => {
  it("synthetic positive fixture accepts identical rooms and ignores TS generics and type-only imports", () => {
    const oneToOne = `
      import { FlashList } from "@shopify/flash-list";
      import type { LocalMessage } from "@/lib/db/types";
      import { RoomHeader } from "@/components/header";
      export function ChatRoom() {
        const ref = useRef<RoomHeader>(null);
        return <><RoomHeader /><FlashList<LocalMessage> data={[]} /></>;
      }
    `;
    const group = `
      import { FlashList } from "@shopify/flash-list";
      import type { GroupMessage } from "@/lib/db/types";
      import { RoomHeader } from "@/components/header";
      export function GroupRoom() {
        return <><RoomHeader /><FlashList<GroupMessage> data={[]} /></>;
      }
    `;
    expect(diffRoomComponents("a.tsx", oneToOne, "b.tsx", group).diffs).toEqual([]);
  });

  it("synthetic negative fixture catches a component rendered in only one room", () => {
    const oneToOne = `
      import { SecurityBadge } from "@/components/badge";
      import { View } from "react-native";
      export function ChatRoom() { return <View><SecurityBadge /></View>; }
    `;
    const group = `
      import { View } from "react-native";
      export function GroupRoom() { return <View />; }
    `;
    const { diffs } = diffRoomComponents("app/A.tsx", oneToOne, "app/B.tsx", group);
    expect(diffs.map((d) => d.side + ":" + d.component)).toEqual(["primary-only:SecurityBadge"]);
  });

  it("allow-list caps match reviewed by-design entries", () => {
    const capResult = checkAllowlistCaps(
      Object.values(ROOM_PARITY_ALLOWLIST).map((e) => e.category),
      ROOM_PARITY_ALLOWLIST_CAPS,
    );
    expect(formatAllowlistCapIssues(capResult)).toEqual([]);
  });

  it("ChatRoom.tsx and GroupRoom.tsx stay in component parity (catches FEAT-34)", () => {
    const { diffs } = diffRoomFiles(
      path.join(repoRoot, "app/ChatRoom.tsx"),
      "app/ChatRoom.tsx",
      path.join(repoRoot, "app/GroupRoom.tsx"),
      "app/GroupRoom.tsx",
    );

    const diffKeys = new Set(
      diffs.map((d) => (d.side === "primary-only" ? d.primaryFile : d.secondaryFile) + "::" + d.component),
    );
    const stale = Object.keys(ROOM_PARITY_ALLOWLIST)
      .filter((k) => k.startsWith("app/ChatRoom.tsx::") || k.startsWith("app/GroupRoom.tsx::"))
      .filter((k) => !diffKeys.has(k));
    expect(stale, "Stale room parity allow-list entries: " + stale.join(", ")).toEqual([]);

    const unexpected = diffs.filter((d) => {
      const file = d.side === "primary-only" ? d.primaryFile : d.secondaryFile;
      return !(file + "::" + d.component in ROOM_PARITY_ALLOWLIST);
    });
    const formatted = unexpected.map((d) => {
      const file = d.side === "primary-only" ? d.primaryFile : d.secondaryFile;
      return "  [" + (d.findingId ?? "PARITY-GAP") + "] " + d.component + " only in " + file + " — Fix: " + d.fixHint;
    });
    expect(
      unexpected,
      "Unreviewed 1:1 vs group component parity gap(s):\n" + formatted.join("\n"),
    ).toEqual([]);
  });

  it("checks ChatInfo.tsx vs GroupInfo.tsx when a dedicated 1:1 info screen exists", () => {
    const chatInfoPath = path.join(repoRoot, "app/ChatInfo.tsx");
    const groupInfoPath = path.join(repoRoot, "app/GroupInfo.tsx");
    expect(existsSync(groupInfoPath)).toBe(true);
    if (!existsSync(chatInfoPath)) {
      // No standalone 1:1 ChatInfo.tsx screen currently exists in app/.
      return;
    }
    const { diffs } = diffRoomFiles(chatInfoPath, "app/ChatInfo.tsx", groupInfoPath, "app/GroupInfo.tsx");
    expect(diffs).toEqual([]);
  });
});

