/**
 * Round 0 UI fix: ActivityTextInput applies the active app theme's text / placeholder colors as
 * defaults (under the caller's style), and every input that had no explicit color uses it.
 * Looped over every palette in APP_THEMES × light/dark.
 */
import React from "react";
import { StyleSheet, TextInput as RNTextInput } from "react-native";
import { act, fireEvent, screen, userEvent } from "@testing-library/react-native";

import LinkDeviceScreen from "@/app/(auth)/link-device";
import RegisterScreen from "@/app/(auth)/register";
import SetAppPinScreen from "@/app/(auth)/set-app-pin";
import DevicePolicyScreen from "@/app/device-policy";
import DevicesScreen from "@/app/devices";
import LinkApproveScreen from "@/app/link-approve";
import LockScreen from "@/app/lock";
import { RecoveryCodeEntry } from "@/components/identity/recovery-code-entry";
import { randomWordPositions, RecoveryCodeSetup } from "@/components/identity/recovery-code-setup";
import { TextInput } from "@/components/ui/activity-text-input";
import { APP_THEMES, resolveThemeColors, type ThemeId } from "@/constants/theme";
import { entropyToWords, generateRecoveryEntropy } from "@/lib/identity/recovery-code";
import { DEFAULT_POLICY } from "@/lib/identity/types";
import { useThemeStore } from "@/stores/theme-store";
import { mockAppServices, mockDeviceLinkService, randomId, renderWithServices } from "./helpers";

type Mode = "light" | "dark";
const THEME_CASES: [string, ThemeId, Mode][] = APP_THEMES.flatMap((t) => [
  [`${t.id} light`, t.id, "light" as Mode],
  [`${t.id} dark`, t.id, "dark" as Mode],
]);

function setTheme(themeId: ThemeId, mode: Mode) {
  useThemeStore.setState({ themeId, mode });
}

// --- WCAG 2.x contrast (alpha composited over the background behind it) ---
type RGBA = [number, number, number, number];
function parseColor(c: string): RGBA {
  const s = c.trim();
  if (s.startsWith("#")) {
    const h = s.slice(1);
    const full = h.length === 3 || h.length === 4 ? h.split("").map((x) => x + x).join("") : h;
    const n = (i: number) => parseInt(full.slice(i, i + 2), 16);
    return [n(0), n(2), n(4), full.length === 8 ? n(6) / 255 : 1];
  }
  const m = /^rgba?\(([^)]+)\)$/.exec(s);
  if (!m) throw new Error(`unsupported color ${c}`);
  const v = m[1]!.split(",").map((x) => Number(x.trim()));
  return [v[0]!, v[1]!, v[2]!, v[3] ?? 1];
}
function composite(fg: RGBA, bg: RGBA): RGBA {
  const a = fg[3];
  return [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a), 1];
}
function luminance([r, g, b]: RGBA): number {
  const f = (x: number) => {
    const v = x / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
export function contrastRatio(fg: string, bg: string, behind = "#FFFFFF"): number {
  const base = composite(parseColor(bg), parseColor(behind));
  const top = composite(parseColor(fg), base);
  const [hi, lo] = [luminance(top), luminance(base)].sort((a, b) => b - a) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

type InputNode = ReturnType<typeof screen.getByPlaceholderText>;
function inputColors(node: InputNode) {
  const flat = (StyleSheet.flatten(node.props.style) ?? {}) as { color?: string; backgroundColor?: string };
  return {
    color: flat.color,
    placeholder: node.props.placeholderTextColor as string | undefined,
    background: flat.backgroundColor,
  };
}
function allInputs(): InputNode[] {
  return screen.container.queryAll((i) => i.type === "TextInput") as unknown as InputNode[];
}

afterEach(() => {
  useThemeStore.setState({ themeId: "smashPulse", mode: "light" });
});

describe("theme fixtures", () => {
  it("covers all 16 palettes in light and dark (32 cases)", () => {
    expect(APP_THEMES).toHaveLength(16);
    expect(THEME_CASES).toHaveLength(32);
  });
});

describe("ActivityTextInput theme defaults", () => {
  it.each(THEME_CASES)("%s: default color/placeholder/cursor come from the theme", async (_n, themeId, mode) => {
    setTheme(themeId, mode);
    const c = resolveThemeColors(themeId, mode);
    await renderWithServices(<TextInput testID="i" placeholder="p" />);
    const got = inputColors(screen.getByTestId("i"));
    expect(got.color).toBe(c.text);
    expect(got.placeholder).toBe(c.textMuted);
    const node = screen.getByTestId("i");
    expect(node.props.cursorColor).toBe(c.tint);
    expect(node.props.selectionColor).toBe(c.tint);
  });

  it.each(THEME_CASES)("%s: an explicit caller color and placeholder win", async (_n, themeId, mode) => {
    setTheme(themeId, mode);
    const explicit = `#${randomId("").replace(/[^0-9a-f]/g, "0").slice(-6).padEnd(6, "1")}`;
    await renderWithServices(
      <>
        <TextInput testID="style" style={[{ fontSize: 12 }, { color: explicit }]} placeholderTextColor={explicit} />
        <TextInput testID="cursor" cursorColor={explicit} selectionColor={explicit} />
      </>,
    );
    expect(inputColors(screen.getByTestId("style")).color).toBe(explicit);
    expect(inputColors(screen.getByTestId("style")).placeholder).toBe(explicit);
    expect(screen.getByTestId("cursor").props.cursorColor).toBe(explicit);
    expect(screen.getByTestId("cursor").props.selectionColor).toBe(explicit);
  });

  it("re-renders with the new theme when the theme changes", async () => {
    setTheme("smashPulse", "light");
    await renderWithServices(<TextInput testID="i" />);
    expect(inputColors(screen.getByTestId("i")).color).toBe(resolveThemeColors("smashPulse", "light").text);
    await act(() => setTheme("smashPulse", "dark"));
    expect(inputColors(screen.getByTestId("i")).color).toBe(resolveThemeColors("smashPulse", "dark").text);
  });

  it.each(THEME_CASES)("%s: text ≥ 4.5:1 and placeholder ≥ 3:1 against the theme background", (_n, themeId, mode) => {
    const c = resolveThemeColors(themeId, mode);
    expect(contrastRatio(c.text, c.background)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(c.textMuted, c.background)).toBeGreaterThanOrEqual(3);
  });
});

// --- Screens whose inputs had no explicit color ---

const mockUnlock = jest.fn();
jest.mock("@/lib/providers/app-lock-provider", () => ({
  useAppLock: () => ({
    unlock: (...args: unknown[]) => mockUnlock(...args),
    isUnlocked: false,
    dbReady: false,
    lockEpoch: 0,
    lock: jest.fn(),
    beginSuppressBackgroundLock: jest.fn(),
    endSuppressBackgroundLock: jest.fn(),
  }),
}));
jest.mock("@/lib/providers/auth-provider", () => ({
  useAuth: () => ({ refresh: jest.fn(async () => undefined), isLoggedIn: false, isLoading: false, signOut: jest.fn() }),
}));
jest.mock("@/lib/identity/app-hardware-keys", () => ({ setScreenCaptureBlocked: jest.fn() }));

jest.mock("@/lib/auth/registration", () => ({
  registerUser: jest.fn(),
  signInOnThisPhone: jest.fn(),
}));

const mockFlows = {
  startLinkWithServices: jest.fn(),
  pollLinkWithServices: jest.fn(),
  completeLinkWithServices: jest.fn(),
  approverDepsFromServices: jest.fn(async () => ({})),
  renameDeviceFromServices: jest.fn(async () => ({})),
  revokeDeviceFromServices: jest.fn(async () => ({})),
  rotateUskFromServices: jest.fn(async () => ({})),
};
jest.mock("@/lib/auth/link-flows", () => ({
  startLinkWithServices: (...a: unknown[]) => (mockFlows.startLinkWithServices as (...x: unknown[]) => unknown)(...a),
  pollLinkWithServices: (...a: unknown[]) => (mockFlows.pollLinkWithServices as (...x: unknown[]) => unknown)(...a),
  completeLinkWithServices: (...a: unknown[]) => (mockFlows.completeLinkWithServices as (...x: unknown[]) => unknown)(...a),
  approverDepsFromServices: (...a: unknown[]) => (mockFlows.approverDepsFromServices as (...x: unknown[]) => unknown)(...a),
  renameDeviceFromServices: (...a: unknown[]) => (mockFlows.renameDeviceFromServices as (...x: unknown[]) => unknown)(...a),
  revokeDeviceFromServices: (...a: unknown[]) => (mockFlows.revokeDeviceFromServices as (...x: unknown[]) => unknown)(...a),
  rotateUskFromServices: (...a: unknown[]) => (mockFlows.rotateUskFromServices as (...x: unknown[]) => unknown)(...a),
}));

const mockLinking = {
  inspectLink: jest.fn(),
  approveLinkPending: jest.fn(),
  approveLinkWithMik: jest.fn(),
  startCosign: jest.fn(),
  checkCosignRequest: jest.fn(),
  cosignLink: jest.fn(),
  vetoDevice: jest.fn(),
  revokeDeviceWithMik: jest.fn(),
};
jest.mock("@/lib/identity/device-linking", () => ({
  DeviceLinkError: class DeviceLinkError extends Error {},
  inspectLink: (...a: unknown[]) => (mockLinking.inspectLink as (...x: unknown[]) => unknown)(...a),
  approveLinkPending: (...a: unknown[]) => (mockLinking.approveLinkPending as (...x: unknown[]) => unknown)(...a),
  approveLinkWithMik: (...a: unknown[]) => (mockLinking.approveLinkWithMik as (...x: unknown[]) => unknown)(...a),
  startCosign: (...a: unknown[]) => (mockLinking.startCosign as (...x: unknown[]) => unknown)(...a),
  checkCosignRequest: (...a: unknown[]) => (mockLinking.checkCosignRequest as (...x: unknown[]) => unknown)(...a),
  cosignLink: (...a: unknown[]) => (mockLinking.cosignLink as (...x: unknown[]) => unknown)(...a),
  vetoDevice: (...a: unknown[]) => (mockLinking.vetoDevice as (...x: unknown[]) => unknown)(...a),
  revokeDeviceWithMik: (...a: unknown[]) => (mockLinking.revokeDeviceWithMik as (...x: unknown[]) => unknown)(...a),
}));

const dev = (o: Record<string, unknown> = {}) => ({
  deviceId: randomId("dev"),
  name: "Phone",
  hwLevel: "STRONGBOX" as const,
  state: "ACTIVE" as const,
  activatesAt: null,
  isThisDevice: false,
  ...o,
});

type ScreenCase = {
  name: string;
  /** Renders the screen in a state where its inputs are visible; returns the minimum input count. */
  show: () => Promise<number>;
};

const SCREENS: ScreenCase[] = [
  {
    name: "Create account (register) username",
    show: async () => {
      await renderWithServices(<RegisterScreen />);
      return 1;
    },
  },
  {
    name: "Link this phone (link-device) PIN + confirm",
    show: async () => {
      await renderWithServices(<LinkDeviceScreen />);
      return 2;
    },
  },
  {
    name: "Set app PIN",
    show: async () => {
      await renderWithServices(<SetAppPinScreen />);
      return 1;
    },
  },
  {
    name: "Lock screen PIN",
    show: async () => {
      const services = mockAppServices({
        kekManager: {
          hasKek: jest.fn(async () => true),
          getLockMode: jest.fn(async () => "pin" as const),
          getPassphraseForDb: jest.fn(async () => "pass"),
          clearCachedPassphrase: jest.fn(),
          hasCachedPassphrase: jest.fn(() => false),
          canUseBiometric: jest.fn(async () => false),
        } as never,
      });
      const user = userEvent.setup();
      await renderWithServices(<LockScreen />, services);
      await user.press(await screen.findByTestId("lock-toggle-input-mode"));
      await screen.findByPlaceholderText(/App PIN/i);
      return 1;
    },
  },
  {
    name: "Recovery code setup (confirm words)",
    show: async () => {
      const words = entropyToWords(generateRecoveryEntropy());
      const positions = randomWordPositions(24);
      const user = userEvent.setup();
      await renderWithServices(
        <RecoveryCodeSetup words={words} onConfirmed={jest.fn()} setScreenCaptureBlocked={jest.fn()} pickPositions={() => positions} />,
      );
      await user.press(screen.getByText("I wrote it down"));
      return positions.length;
    },
  },
  {
    name: "Recovery code entry (words + passphrase)",
    show: async () => {
      await renderWithServices(<RecoveryCodeEntry onRestore={jest.fn()} />);
      return 2;
    },
  },
  {
    name: "Recovery code entry (shares + passphrase)",
    show: async () => {
      const user = userEvent.setup();
      await renderWithServices(<RecoveryCodeEntry onRestore={jest.fn()} />);
      await user.press(screen.getByText(/shares/i));
      return 3;
    },
  },
  {
    name: "Your devices (remove dialog: words + passphrase)",
    show: async () => {
      const me = dev({ isThisDevice: true });
      const other = dev({ name: "Old phone" });
      const deviceLinkService = mockDeviceLinkService({ thisDevice: me, devices: [me, other] } as never);
      const user = userEvent.setup();
      await renderWithServices(<DevicesScreen />, mockAppServices({ deviceLinkService } as never));
      await user.press(await screen.findByTestId(`remove-${other.deviceId}`));
      expect(screen.getByTestId("remove-recovery-words")).toBeTruthy();
      return 2;
    },
  },
  {
    name: "Device approval rules (loosening: words + passphrase)",
    show: async () => {
      const me = dev({ isThisDevice: true });
      const deviceLinkService = mockDeviceLinkService({ thisDevice: me, devices: [me], policy: DEFAULT_POLICY } as never);
      await renderWithServices(<DevicePolicyScreen />, mockAppServices({ deviceLinkService } as never));
      await act(async () => await fireEvent(screen.getByTestId("policy-remove-cosign"), "valueChange", true));
      expect(screen.getByTestId("policy-recovery-words")).toBeTruthy();
      return 2;
    },
  },
  {
    name: "Link a new device (paste link text)",
    show: async () => {
      await renderWithServices(<LinkApproveScreen />);
      expect(screen.getByTestId("link-manual-input")).toBeTruthy();
      return 1;
    },
  },
  {
    name: "Link a new device (recovery-code approval: words + passphrase)",
    show: async () => {
      mockLinking.inspectLink.mockResolvedValue({ qr: { linkId: randomId("l"), name: "Pixel" }, safetyCode: "1234 5678", keys: {}, session: {} });
      const user = userEvent.setup();
      await renderWithServices(<LinkApproveScreen />);
      await user.type(screen.getByTestId("link-manual-input"), "gdot-link:v1:abc");
      await user.press(screen.getByText("Continue"));
      await screen.findByTestId("approve-safety-code");
      await user.press(screen.getByTestId("link-mode-mik"));
      expect(screen.getByTestId("link-recovery-words")).toBeTruthy();
      return 2;
    },
  },
];

describe("screens: inputs use the active theme's text and placeholder colors", () => {
  for (const s of SCREENS) {
    it.each(THEME_CASES)(`${s.name} — %s`, async (_n, themeId, mode) => {
      setTheme(themeId, mode);
      const min = await s.show();
      const c = resolveThemeColors(themeId, mode);
      const inputs = allInputs();
      expect(inputs.length).toBeGreaterThanOrEqual(min);
      for (const node of inputs) {
        const got = inputColors(node);
        expect(got.color).toBe(c.text);
        expect(got.placeholder).toBe(c.textMuted);
      }
    });
  }
});
