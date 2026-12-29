import React from "react";
import { StyleSheet, Text } from "react-native";
import { screen, within } from "@testing-library/react-native";

import { ChatMessageRow } from "@/components/chat/chat-message-row";
import { APP_THEMES, resolveThemeColors, type ThemeId } from "@/constants/theme";
import {
  bubbleMetaColorsFor,
  bubbleTickColorsFor,
  computeBubbleMetaColors,
  computeBubbleTickColors,
  type BubbleMetaColors,
} from "@/lib/ui/bubble-meta-colors";
import {
  contrastRatio,
  highestContrastCandidate,
  parseColor,
  readableMetaColor,
  toHex,
  withAlpha,
} from "@/lib/ui/contrast";
import type { Message } from "@/lib/chat/types";
import { useThemeStore } from "@/stores/theme-store";

import { randomId, renderWithServices } from "./helpers";

type Mode = "light" | "dark";
const THEME_CASES: [string, ThemeId, Mode][] = APP_THEMES.flatMap((t) => [
  [`${t.id} light`, t.id, "light" as Mode],
  [`${t.id} dark`, t.id, "dark" as Mode],
]);

function setTheme(themeId: ThemeId, mode: Mode) {
  useThemeStore.setState({ themeId, mode });
}

// Leave the global theme store as it was, so test order never matters.
const INITIAL_THEME = { themeId: useThemeStore.getState().themeId, mode: useThemeStore.getState().mode };
afterAll(() => {
  useThemeStore.setState(INITIAL_THEME);
});

// ---------------------------------------------------------------------------------------------
// (a) Unit tests: readableMetaColor and helpers
// ---------------------------------------------------------------------------------------------
describe("readableMetaColor (unit)", () => {
  it("returns the preferred color unchanged when it already reaches the minimum ratio", () => {
    expect(readableMetaColor("#475569", "#1E1B4B", "#FFFFFF")).toBe("#475569");
    const pref = "rgba(255,255,255,0.9)";
    expect(readableMetaColor(pref, "#000000", "#000000")).toBe(pref);
  });

  it("blends toward the fallback in fixed steps and returns the first passing step (opaque hex)", () => {
    // White on a light grey is 1.04:1; blend toward black.
    const bg = "#EEEEEE";
    const out = readableMetaColor("#FFFFFF", "#000000", bg);
    expect(out).toMatch(/^#[0-9A-F]{6}$/);
    expect(contrastRatio(out, bg)).toBeGreaterThanOrEqual(4.5);
    // It is the FIRST passing 1% step: the previous step is still below 4.5:1.
    const prevStepIndex = Math.round(((parseColor(out)[0] - 255) / (0 - 255)) * 100) - 1;
    const prev = 255 + (0 - 255) * (prevStepIndex / 100);
    expect(contrastRatio(toHex([prev, prev, prev, 1]), bg)).toBeLessThan(4.5);
  });

  it("is deterministic: same inputs, same output, repeated", () => {
    const run = () => readableMetaColor("rgba(255,255,255,0.7)", "#000000", "#FB7185");
    const first = run();
    for (let i = 0; i < 20; i++) expect(run()).toBe(first);
  });

  it("is always on the segment between preferred and fallback (never a foreign color)", () => {
    // preferred = red, fallback = blue on white: every blend stays on the red→blue line (g=0, r+b=255)
    const out = readableMetaColor("#FF0000", "#0000FF", "#FFFFFF");
    const [r, g, b] = parseColor(out);
    expect(g).toBe(0);
    expect(r + b).toBeGreaterThanOrEqual(254);
    expect(r + b).toBeLessThanOrEqual(256);
    expect(contrastRatio(out, "#FFFFFF")).toBeGreaterThanOrEqual(4.5);
  });

  it("starts the blend from the preferred color as displayed (composited over the background)", () => {
    // preferred red 20% over white = (255, 204, 204) → blend toward blue keeps g=b on the way down
    const out = readableMetaColor("rgba(255,0,0,0.2)", "#0000FF", "#FFFFFF");
    const [r, g, b] = parseColor(out);
    const start = [255, 204, 204];
    const end = [0, 0, 255];
    // Solve t from g: g = 204 (1 - t); then check the other channels are consistent (rounding ±2).
    const t = 1 - g / start[1]!;
    expect(t).toBeGreaterThan(0);
    expect(t).toBeLessThanOrEqual(1);
    expect(Math.abs(r - (start[0]! + (end[0] - start[0]!) * t))).toBeLessThanOrEqual(2);
    expect(Math.abs(b - (start[2]! + (end[2] - start[2]!) * t))).toBeLessThanOrEqual(2);
  });

  it("composites translucent preferred colors over the background", () => {
    // Black at 50% over white == #808080-ish, contrast ≈ 3.95 < 4.5 → needs blending.
    const out = readableMetaColor("rgba(0,0,0,0.5)", "#000000", "#FFFFFF");
    expect(out).not.toBe("rgba(0,0,0,0.5)");
    expect(contrastRatio(out, "#FFFFFF")).toBeGreaterThanOrEqual(4.5);
    // Black at 90% over white ≈ 16:1 → passes and is returned unchanged.
    expect(readableMetaColor("rgba(0,0,0,0.9)", "#000000", "#FFFFFF")).toBe("rgba(0,0,0,0.9)");
  });

  it("composites a translucent background over white before judging contrast", () => {
    // Translucent black background over white behind is grey-ish; opaque black text passes.
    expect(readableMetaColor("#000000", "#FFFFFF", "rgba(0,0,0,0.05)")).toBe("#000000");
  });

  it("honors a custom minRatio", () => {
    const out = readableMetaColor("#FFFFFF", "#000000", "#FFFFFF", 7);
    expect(contrastRatio(out, "#FFFFFF")).toBeGreaterThanOrEqual(7);
  });

  it("edge: if even the fallback is insufficient, returns the highest-contrast blend on the segment", () => {
    // Mid grey background: neither white (~4.0) nor black (~5.3?) can... choose a ratio impossible
    // for both endpoints: minRatio 21 (max possible is 21:1).
    const bg = "#808080";
    const out = readableMetaColor("#FFFFFF", "#000000", bg, 21);
    const cw = contrastRatio("#FFFFFF", bg);
    const cb = contrastRatio("#000000", bg);
    expect(contrastRatio(out, bg)).toBeGreaterThanOrEqual(Math.max(cw, cb) - 0.01);
  });

  it("edge: preferred equals fallback and fails → returns the endpoint (no crash, no loop)", () => {
    const out = readableMetaColor("#FFFFFF", "#FFFFFF", "#FFFFFF");
    expect(contrastRatio(out, "#FFFFFF")).toBeCloseTo(1, 5);
  });

  it("edge: zero/negative steps still terminates with a valid color", () => {
    const out = readableMetaColor("#FFFFFF", "#000000", "#FFFFFF", 4.5, 0);
    expect(out).toBe("#000000");
  });

  it("parses hex shorthand, 8-digit hex and rgb()", () => {
    expect(parseColor("#fff")).toEqual([255, 255, 255, 1]);
    expect(parseColor("#00000080")[3]).toBeCloseTo(128 / 255, 5);
    expect(parseColor("rgb(1, 2, 3)")).toEqual([1, 2, 3, 1]);
    expect(() => parseColor("not-a-color")).toThrow(/unsupported color/);
    expect(() => parseColor("#12")).toThrow(/unsupported color/);
  });

  it("withAlpha keeps RGB and scales alpha; highestContrastCandidate is stable on ties", () => {
    expect(withAlpha("#1F0F1A", 0.7)).toBe("rgba(31,15,26,0.7)");
    expect(withAlpha("rgba(10,20,30,0.5)", 0.5)).toBe("rgba(10,20,30,0.25)");
    expect(highestContrastCandidate("#FFFFFF", ["#FFFFFF", "#000000"])).toBe("#000000");
    // Equal contrast (white vs white) → first candidate wins.
    expect(highestContrastCandidate("#808080", ["#FFFFFF", "#ffffff"])).toBe("#FFFFFF");
  });

  it("contrastRatio matches WCAG reference values", () => {
    expect(contrastRatio("#000000", "#FFFFFF")).toBeCloseTo(21, 5);
    expect(contrastRatio("#777777", "#FFFFFF")).toBeCloseTo(4.48, 2);
  });
});

// ---------------------------------------------------------------------------------------------
// (b) + (c) All 16 palettes × light/dark: ≥ 4.5:1 and an exact table of computed colors
// ---------------------------------------------------------------------------------------------

/**
 * Exact computed meta colors per theme + mode. If a palette or the algorithm changes, this table
 * fails and shows the new value, so every color change is visible in review.
 */
const EXPECTED_META_COLORS: Record<string, BubbleMetaColors> = {
  "smashPulse light": { received: "#475569", sent: "#FEF9FA", media: "#475569" },
  "smashPulse dark": { received: "#94A3B8", sent: "rgba(0,0,0,0.7)", media: "#94A3B8" },
  "aurora light": { received: "#475569", sent: "#D9D7F9", media: "#475569" },
  "aurora dark": { received: "#94A3B8", sent: "rgba(0,0,0,0.7)", media: "#94A3B8" },
  "midnightGold light": { received: "#57534E", sent: "rgba(255,255,255,0.7)", media: "#57534E" },
  "midnightGold dark": { received: "#A8A29E", sent: "rgba(0,0,0,0.7)", media: "#A8A29E" },
  "emberGlow light": { received: "#57534E", sent: "rgba(0,0,0,0.7)", media: "#57534E" },
  "emberGlow dark": { received: "#A8A29E", sent: "rgba(0,0,0,0.7)", media: "#A8A29E" },
  "cyberTeal light": { received: "#475569", sent: "#DDECEB", media: "#475569" },
  "cyberTeal dark": { received: "#A6B5C5", sent: "rgba(0,0,0,0.7)", media: "#A6B5C5" },
  "cosmicViolet light": { received: "#475569", sent: "#D8C6F5", media: "#475569" },
  "cosmicViolet dark": { received: "#94A3B8", sent: "rgba(0,0,0,0.7)", media: "#94A3B8" },
  "slateSignal light": { received: "#475569", sent: "rgba(255,255,255,0.7)", media: "#475569" },
  "slateSignal dark": { received: "#94A3B8", sent: "#0E1E3A", media: "#94A3B8" },
  "forestMint light": { received: "#475569", sent: "#DDEDE8", media: "#475569" },
  "forestMint dark": { received: "#B9C9D2", sent: "rgba(0,0,0,0.7)", media: "#B9C9D2" },
  "horizonSky light": { received: "#475569", sent: "#001621", media: "#475569" },
  "horizonSky dark": { received: "#BDCAD8", sent: "rgba(0,0,0,0.7)", media: "#BDCAD8" },
  "aurumVault light": { received: "#475569", sent: "#402302", media: "#475569" },
  "aurumVault dark": { received: "#94A3B8", sent: "#120C20", media: "#94A3B8" },
  "arcadeNeon light": { received: "#475569", sent: "#3B0F17", media: "#475569" },
  "arcadeNeon dark": { received: "#95A4B9", sent: "#3B0F17", media: "#95A4B9" },
  "studioBlush light": { received: "#475569", sent: "#FFFCFD", media: "#475569" },
  "studioBlush dark": { received: "#9AA8BC", sent: "rgba(0,0,0,0.7)", media: "#9AA8BC" },
  "clinicWave light": { received: "#475569", sent: "#E1EEF1", media: "#475569" },
  "clinicWave dark": { received: "#BECFDA", sent: "rgba(0,0,0,0.7)", media: "#BECFDA" },
  "editorialZinc light": { received: "#475569", sent: "rgba(255,255,255,0.7)", media: "#475569" },
  "editorialZinc dark": { received: "#A1A1AA", sent: "rgba(0,0,0,0.7)", media: "#A1A1AA" },
  "hiveAmber light": { received: "#57534E", sent: "rgba(0,0,0,0.7)", media: "#57534E" },
  "hiveAmber dark": { received: "#B1ABA6", sent: "#0E1E3A", media: "#B1ABA6" },
  "velvetGroove light": { received: "#475569", sent: "#062E15", media: "#475569" },
  "velvetGroove dark": { received: "#95A4B9", sent: "rgba(0,0,0,0.7)", media: "#95A4B9" },
};

describe("bubble meta colors across all themes", () => {
  it("covers all 16 palettes × light/dark", () => {
    expect(THEME_CASES).toHaveLength(32);
    expect(Object.keys(EXPECTED_META_COLORS)).toHaveLength(32);
  });

  it.each(THEME_CASES)("%s: received, sent and media timestamps are ≥ 4.5:1", (_n, themeId, mode) => {
    const c = resolveThemeColors(themeId, mode);
    const meta = computeBubbleMetaColors(c);
    expect(contrastRatio(meta.received, c.surfaceElevated)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(meta.sent, c.primary)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(meta.media, c.background)).toBeGreaterThanOrEqual(4.5);
  });

  it.each(THEME_CASES)("%s: computed colors match the locked table", (name, themeId, mode) => {
    const meta = computeBubbleMetaColors(resolveThemeColors(themeId, mode));
    expect(meta).toEqual(EXPECTED_META_COLORS[name]);
  });

  it.each(THEME_CASES)("%s: read and failed delivery tick colors are ≥ 4.5:1", (_n, themeId, mode) => {
    const c = resolveThemeColors(themeId, mode);
    const ticks = computeBubbleTickColors(c);
    expect(contrastRatio(ticks.sentRead, c.primary)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(ticks.sentFailed, c.primary)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(ticks.mediaRead, c.background)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(ticks.mediaFailed, c.background)).toBeGreaterThanOrEqual(4.5);
  });

  it("memoizes per colors object", () => {
    const c = resolveThemeColors("smashPulse", "dark");
    expect(bubbleMetaColorsFor(c)).toBe(bubbleMetaColorsFor(c));
    expect(bubbleTickColorsFor(c)).toBe(bubbleTickColorsFor(c));
  });

  it("optional per-theme overrides win over the computed color", () => {
    const base = resolveThemeColors("smashPulse", "dark");
    const pinned = {
      ...base,
      bubbleMetaReceived: "#123456",
      bubbleMetaSent: "#654321",
      bubbleMetaMedia: "#ABCDEF",
    };
    expect(computeBubbleMetaColors(pinned)).toEqual({
      received: "#123456",
      sent: "#654321",
      media: "#ABCDEF",
    });
  });
});

// ---------------------------------------------------------------------------------------------
// (d) Render: ChatMessageRow uses the computed color, 1:1 and group, incoming and outgoing
// ---------------------------------------------------------------------------------------------
type Variant = "1:1" | "group";
const VARIANTS: Variant[] = ["1:1", "group"];

function makeMessage(over: Partial<Message>): Message {
  return {
    id: randomId("msg"),
    chatId: randomId("chat"),
    sender: "peer",
    time: "12:34",
    kind: "text",
    text: `body_${randomId("t")}`,
    ...over,
  };
}

const noop = jest.fn();
const ROW_PROPS = {
  isActive: false,
  onLongPress: noop,
  onReactionPress: noop,
  onActivatePlayback: noop,
  onDeactivatePlayback: noop,
  onDownloadMedia: noop,
};

/** Renders several rows in ONE tree (a second render() would replace the first). */
function renderRows(items: Message[], variant: Variant, senderName: string) {
  const currentUserId = randomId("u");
  return renderWithServices(
    <>
      {items.map((item) => (
        <ChatMessageRow
          key={item.id}
          item={item}
          currentUserId={currentUserId}
          {...ROW_PROPS}
          // Group rooms pass a sender-name header (incoming) and a receipt footer; 1:1 passes neither.
          header={
            variant === "group" && item.sender !== "me" ? (
              <Text testID={`sender-${item.id}`}>{senderName}</Text>
            ) : undefined
          }
          footer={variant === "group" ? <Text testID={`receipt-${item.id}`}>read</Text> : undefined}
        />
      ))}
    </>,
  );
}

function colorOf(node: { props: { style?: unknown } }): string | undefined {
  return (StyleSheet.flatten(node.props.style as never) as { color?: string } | undefined)?.color;
}

function timeNode(time: string) {
  // Text bubbles append delivery ticks (" ✓✓") to the same Text, so match the time prefix.
  return screen.getByText(new RegExp(`^${time}`));
}

describe.each(VARIANTS)("ChatMessageRow meta color (%s)", (variant) => {
  const senderName = `Alice_${randomId("n")}`;

  it.each(THEME_CASES)("%s: incoming and outgoing text bubbles use the computed meta colors", async (_n, themeId, mode) => {
    setTheme(themeId, mode);
    const expected = computeBubbleMetaColors(resolveThemeColors(themeId, mode));
    const incoming = makeMessage({ sender: "peer", time: "09:01" });
    const outgoing = makeMessage({
      sender: "me",
      isMine: true,
      time: "09:02",
      deliveryStatus: "delivered",
    });
    await renderRows([incoming, outgoing], variant, senderName);
    expect(colorOf(timeNode("09:01"))).toBe(expected.received);
    // The group header (sender name) is present only in the group variant, so both code paths run.
    if (variant === "group") expect(screen.getByTestId(`sender-${incoming.id}`)).toBeTruthy();
    // The fixed-width delivery slot uses the same color as the timestamp.
    expect(colorOf(timeNode("09:02"))).toBe(expected.sent);
    const tick = within(screen.getByTestId("delivery-status-slot-" + outgoing.id)).getByText("✓✓");
    expect(colorOf(tick)).toBe(expected.sent);
  });

  it.each(THEME_CASES)("%s: voice/video timestamps (both directions) use the media meta color", async (_n, themeId, mode) => {
    setTheme(themeId, mode);
    const expected = computeBubbleMetaColors(resolveThemeColors(themeId, mode));
    const voiceMine = makeMessage({ sender: "me", isMine: true, kind: "voice", time: "10:01", durationMs: 3000, transferState: "pending", attachmentId: randomId("att") });
    const videoPeer = makeMessage({ sender: "peer", kind: "video", time: "10:02", durationMs: 4000, transferState: "pending", attachmentId: randomId("att") });
    await renderRows([voiceMine, videoPeer], variant, senderName);
    expect(colorOf(screen.getByText("10:01"))).toBe(expected.media);
    expect(colorOf(screen.getByText("10:02"))).toBe(expected.media);
  });
});
