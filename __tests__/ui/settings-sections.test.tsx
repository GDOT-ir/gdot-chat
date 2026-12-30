import React from "react";
import { Alert, Dimensions, StyleSheet, type TextStyle, type ViewStyle } from "react-native";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react-native";

import SettingsScreen from "@/app/(tabs)/settings";
import { settingsSections } from "@/constants/profile-data";
import type { AppColorScheme } from "@/constants/theme";
import { CrashReportsCard } from "@/components/telemetry/crash-reports-card";
import { DEFAULT_MESH_SETTINGS, type MeshSettings } from "@/lib/mesh/mesh-types";
import { profilePrefsStorage } from "@/lib/storage/profile-prefs-storage";
import { useSettingsStore } from "@/stores/settings-store";
import { useColors } from "@/stores/theme-store";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn(), canGoBack: jest.fn(() => true) };
jest.mock("expo-router", () => ({
  useRouter: () => mockRouter,
  useLocalSearchParams: jest.fn(() => ({})),
  usePathname: jest.fn(() => "/"),
  useSegments: jest.fn(() => []),
  Stack: { Screen: () => null },
  router: mockRouter,
  useFocusEffect: (cb: () => void | (() => void)) => {
    const React = require("react");
    React.useEffect(() => {
      const cleanup = cb();
      return typeof cleanup === "function" ? cleanup : undefined;
    }, [cb]);
  },
}));

const mockSignOut = jest.fn(async () => ({ failures: [] }));
jest.mock("@/lib/providers/auth-provider", () => ({
  useAuth: () => ({ signOut: mockSignOut }),
}));

jest.mock("@/lib/providers/app-lock-provider", () => ({
  AppLockProvider: ({ children }: { children: React.ReactNode }) => children,
  useAppLock: () => ({
    beginSuppressBackgroundLock: jest.fn(),
    endSuppressBackgroundLock: jest.fn(),
    lockPrefs: require("@/lib/session/lock-prefs").defaultLockPrefs("android"),
    setLockPrefs: jest.fn(async () => undefined),
  }),
}));

type HostNode = {
  type: string;
  props: Record<string, unknown> & { testID?: string; style?: unknown };
  children: (HostNode | string)[] | null;
  parent: HostNode | null;
};

type Entry = { id?: string; label: string };
const row = (id: string, label: string): Entry => ({ id: "settings-row-" + id, label });
const card = (id: string, label: string): Entry => ({ id, label });

const categories: { id: string; title: string; entries: Entry[] }[] = [
  { id: "account", title: "Account", entries: [row("edit-profile", "Edit profile")] },
  {
    id: "privacy",
    title: "Privacy",
    entries: [
      card("settings-read-receipts-card", "Read receipts"),
      card("settings-group-add-policy-card", "Who can add me to groups"),
      card("settings-blocked-users-card", "Blocked users"),
      row("group-unverified-block", "Don't send to groups with unverified new members"),
      card("settings-sealed-sender-card", "Sealed Sender"),
      row("privacy", "Privacy and safety"),
    ],
  },
  {
    id: "security",
    title: "Security",
    entries: [
      card("app-lock-card", "App lock & devices"),
      card("settings-kt-witness-card", "Key Transparency Witnesses"),
      card("settings-security-summary-card", "Safety checkup"),
    ],
  },
  {
    id: "appearance",
    title: "Appearance & notifications",
    entries: [
      card("settings-themes-card", "Themes"),
      row("appearance", "Appearance"),
      row("language", "Language"),
      row("calendar-digits", "Calendar & digits"),
      row("fast-mode", "Lighter mode"),
      row("notifications", "Smart notifications"),
      card("settings-background-delivery-card", "Background delivery"),
    ],
  },
  {
    id: "network",
    title: "Servers & offline messaging",
    entries: [
      card("settings-servers-card", "Servers"),
      row("devices", "Your devices"),
      card("settings-mesh-card", "Phone-to-Phone Mesh"),
    ],
  },
  {
    id: "data",
    title: "Chats, data & backup",
    entries: [
      card("settings-backup-card", "Chat backup"),
      card("settings-storage-summary-card", "Media storage"),
      row("auto-download", "Auto-download media"),
      row("voice-video", "Voice and video messages"),
    ],
  },
  {
    id: "about",
    title: "About & help",
    entries: [
      card("settings-update-card", "App Updates"),
      card("settings-about-legal-card", "About & Legal"),
      card("settings-crash-reports-card", "Crash reporting"),
    ],
  },
  {
    id: "account-management",
    title: "Account management & danger zone",
    entries: [
      card("account-data-card", "Account & Privacy Data"),
      card("settings-logout-button", "Log out"),
    ],
  },
  {
    id: "advanced",
    title: "Advanced",
    entries: [card("settings-advanced-toggle", "Advanced settings")],
  },
];

const defaults = {
  "group-unverified-block": false,
  notifications: true,
  "fast-mode": false,
  "intranet-local-backup-only": false,
};

function flat(style: unknown): TextStyle & ViewStyle {
  if (Array.isArray(style)) {
    return Object.assign({}, ...style.map((part) => flat(part))) as TextStyle & ViewStyle;
  }
  if (style && typeof style === "object") return { ...style } as TextStyle & ViewStyle;
  return (StyleSheet.flatten(style as never) ?? {}) as TextStyle & ViewStyle;
}
function node(id: string): HostNode {
  return screen.getByTestId(id) as unknown as HostNode;
}
function descendants(n: HostNode): HostNode[] {
  return (n.children ?? []).flatMap((child) =>
    typeof child === "string" ? [] : [child, ...descendants(child)],
  );
}
function contains(parent: HostNode, child: HostNode): boolean {
  for (let cursor: HostNode | null = child; cursor; cursor = cursor.parent) {
    if (cursor === parent) return true;
  }
  return false;
}
function textOf(n: HostNode | string): string {
  return typeof n === "string" ? n : (n.children ?? []).map(textOf).join("");
}
function categoryChild(category: HostNode, entry: HostNode): HostNode {
  expect(contains(category, entry)).toBe(true);
  let cursor = entry;
  while (cursor.parent && cursor.parent !== category) cursor = cursor.parent;
  return cursor;
}
function expectHorizontalInner(id: string) {
  const outer = node(id);
  const inner = descendants(outer).find((child) => {
    const style = flat(child.props.style);
    return style.width === "100%" && style.flexDirection === "row";
  });
  expect(inner).toBeDefined();
  expect(flat(inner!.props.style).alignItems).toBe("center");
  expect(contains(outer, inner!)).toBe(true);
}
function expectShrinkable(target: HostNode, boundary: HostNode) {
  let found: (TextStyle & ViewStyle) | undefined;
  for (let cursor: HostNode | null = target; cursor; cursor = cursor.parent) {
    const style = flat(cursor.props.style);
    if (style.minWidth === 0 && (style.flex === 1 || style.flexShrink === 1)) {
      found = style;
      break;
    }
    if (cursor === boundary) break;
  }
  expect(found).toBeDefined();
}

let saved: Map<string, string>;
let palette: AppColorScheme | undefined;
function ThemeProbe() {
  const colors = useColors();
  React.useEffect(() => {
    palette = colors;
  }, [colors]);
  return null;
}

function fixture(meshEnabled = false) {
  let mesh: MeshSettings = { ...DEFAULT_MESH_SETTINGS, enabled: meshEnabled };
  const listeners = new Set<(snapshot: unknown) => void>();
  const snapshot = () => ({
    settings: { ...mesh },
    active: mesh.enabled,
    serverReachable: true,
    manualOverrideActive: false,
    peers: [],
    transportStatus: {
      running: mesh.enabled,
      activeTransports: mesh.enabled ? ["lan"] : [],
      peerCount: 0,
    },
  });
  const meshRelayService = {
    getSettings: jest.fn(() => ({ ...mesh })),
    loadSettings: jest.fn(async () => ({ ...mesh })),
    getSnapshot: jest.fn(snapshot),
    subscribe: jest.fn((cb: (snapshot: unknown) => void) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    }),
    updateSettings: jest.fn(async (patch: Partial<MeshSettings>) => {
      mesh = { ...mesh, ...patch };
      for (const listener of listeners) listener(snapshot());
      return { ...mesh };
    }),
  };
  return mockAppServices({
    meshRelayService
  } as never);
}

async function openSettings(meshEnabled = false) {
  const view = await renderWithServices(
    <>
      <ThemeProbe />
      <SettingsScreen />
    </>,
    fixture(meshEnabled),
  );
  await waitFor(() => {
    expect(screen.getByTestId("app-lock-limit-row")).toBeTruthy();
  });
  return view;
}

const originalWindow = Dimensions.get("window");
const originalScreen = Dimensions.get("screen");

beforeEach(() => {
  saved = new Map<string, string>();
  jest.spyOn(profilePrefsStorage, "getItem").mockImplementation((key) => saved.get(key) ?? null);
  jest.spyOn(profilePrefsStorage, "setItem").mockImplementation((key, value) => {
    saved.set(key, value);
  });
  jest.spyOn(profilePrefsStorage, "removeItem").mockImplementation((key) => {
    saved.delete(key);
  });
  useSettingsStore.getState().resetTogglesToDefaults();
  mockRouter.push.mockClear();
  mockSignOut.mockClear();
});

afterEach(() => {
  Dimensions.set({ window: originalWindow, screen: originalScreen });
  useSettingsStore.getState().resetTogglesToDefaults();
  jest.restoreAllMocks();
});

describe("Settings categories", () => {
  it("shows eight ordered categories in one scroll view with each item in its category", async () => {
    const view = await openSettings();
    await fireEvent.press(screen.getByTestId("settings-advanced-toggle"));
    const scroll = node("settings-screen");
    const viewRoot = view.container as unknown as HostNode;
    const views = [viewRoot, ...descendants(viewRoot)];
    expect(views.filter((n) => n.props.testID === "settings-screen" && /scroll/i.test(String(n.type)))).toHaveLength(1);

    const all = descendants(scroll);
    const headings = all.filter((n) => typeof n.props.testID === "string" && n.props.testID.startsWith("settings-category-heading-"));
    // Host wrappers can repeat test identifiers; keep the outermost match only.
    const unique = (nodes: HostNode[]) =>
      nodes.filter((n) => {
        for (let p = n.parent; p; p = p.parent) {
          if (p.props.testID === n.props.testID) return false;
        }
        return true;
      });
    const headerNodes = unique(headings);
    expect(headerNodes.map(textOf)).toEqual(categories.map((c) => c.title));

    const contentStyle = flat(scroll.props.contentContainerStyle);
    expect(contentStyle.gap).toBeGreaterThanOrEqual(20);
    expect(contentStyle.gap).toBeLessThanOrEqual(24);

    const firstHeadingStyle = flat(headerNodes[0].props.style);
    for (const category of categories) {
      const section = node("settings-category-" + category.id);
      const heading = node("settings-category-heading-" + category.id);
      expect(contains(section, heading)).toBe(true);
      expect(flat(heading.props.style)).toEqual(firstHeadingStyle);
      expect(flat(heading.props.style).textTransform).toBe("uppercase");
      expect(flat(heading.props.style).color).toBe(palette!.textSecondary);
      expect(flat(section.props.style).gap).toBe(12);

      const preorder = [section, ...descendants(section)];
      let previous = -1;
      for (const entry of category.entries) {
        const id = entry.id!;
        expect(unique(all.filter((n) => n.props.testID === id))).toHaveLength(1);
        const element = node(id);
        const outer = categoryChild(section, element);
        expect(flat(outer.props.style).borderRadius).toBe(18);
        expect(flat(outer.props.style).marginBottom ?? 0).toBe(0);
        expect(flat(outer.props.style).marginTop ?? 0).toBe(0);
        expect(flat(outer.props.style).marginVertical ?? 0).toBe(0);
        const index = preorder.indexOf(element);
        expect(index).toBeGreaterThan(previous);
        previous = index;
      }
    }

    const expectedRows = categories.flatMap((c) => c.entries)
      .map((e) => e.id!)
      .filter((id) => id.startsWith("settings-row-"))
      .concat(["settings-row-intranet-local-backup-only"])
      .sort();
    const actualRows = unique(all.filter((n) => typeof n.props.testID === "string" && n.props.testID.startsWith("settings-row-")))
      .map((n) => n.props.testID!)
      .sort();
    expect(actualRows).toEqual(expectedRows);

    for (const id of [
      "settings-change-pin-row",
      "settings-duress-row",
      "settings-devices-row",
      "settings-link-device-row",
      "settings-read-receipts-switch",
      "settings-crash-telemetry-switch",
      "settings-mesh-master-toggle",
      "settings-export-data-button",
      "settings-delete-account-button",
      ...Object.keys(defaults).map((id) => "settings-toggle-" + id),
    ]) {
      expect(screen.getByTestId(id)).toBeTruthy();
    }
  });

  it("opens the existing destinations from settings rows and cards", async () => {
    await openSettings();
    await fireEvent.press(screen.getByTestId("settings-advanced-toggle"));
    const destinations: [string, string][] = [
      ["settings-row-edit-profile", "/edit-profile"],
      ["settings-row-devices", "/devices"],
      ["settings-row-appearance", "/profile-themes"],
      ["settings-row-language", "/language"],
      ["settings-row-calendar-digits", "/calendar-digits"],
      ["settings-themes-card", "/profile-themes"],
      ["settings-backup-card", "/backup"],
      ["settings-servers-card", "/servers"],
      ["settings-blocked-users-card", "/blocked-users"],
      ["settings-about-legal-card", "/about"],
      ["settings-devices-row", "/devices"],
      ["settings-change-pin-row", "/change-pin"],
      ["settings-duress-row", "/duress-pin"],
      ["settings-link-device-row", "/link-approve"],
      ["settings-mesh-open-diagnostics", "/mesh-diagnostics"],
    ];
    const alert = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
    for (const [id, destination] of destinations) {
      mockRouter.push.mockClear();
      await fireEvent.press(screen.getByTestId(id));
      expect(mockRouter.push).toHaveBeenCalledTimes(1);
      expect(mockRouter.push).toHaveBeenCalledWith(destination);
    }
    expect(alert).not.toHaveBeenCalled();

    await fireEvent.press(screen.getByTestId("settings-logout-button"));
    expect(screen.getByText(/All messages on this phone will be deleted/)).toBeTruthy();
    expect(mockSignOut).not.toHaveBeenCalled();
  });

  it.each(Object.entries(defaults))("preserves the default and persists changes for %s", async (id, initial) => {
    const configured = settingsSections.flatMap((s) => s.items).find((item) => item.id === id);
    expect(configured).toEqual(expect.objectContaining({ hasToggle: true, enabled: initial }));
    const view = await openSettings();
    if (id === "intranet-local-backup-only") await fireEvent.press(screen.getByTestId("settings-advanced-toggle"));
    const toggleId = "settings-toggle-" + id;
    expect(screen.getByTestId(toggleId).props.value).toBe(initial);
    const switchProps = screen.getByTestId(toggleId).props;
    expect(switchProps.trackColor ? switchProps.trackColor.false : switchProps.tintColor).toBe(palette!.switchTrackOff);
    expect(switchProps.trackColor ? switchProps.trackColor.true : switchProps.onTintColor).toBe(palette!.tintMuted);
    expect(switchProps.thumbColor ?? switchProps.thumbTintColor).toBe(
      initial ? palette!.tint : palette!.switchThumbOff,
    );

    await fireEvent(screen.getByTestId(toggleId), "valueChange", !initial);
    expect(screen.getByTestId(toggleId).props.value).toBe(!initial);
    expect(useSettingsStore.getState().getToggle(id)).toBe(!initial);

    await view.unmount();
    const stored = [...saved.values()].map((value) => JSON.parse(value) as { state?: { toggles?: Record<string, boolean> } });
    expect(stored.some((value) => value.state?.toggles?.[id] === !initial)).toBe(true);

    // Resetting writes the defaults; retain the saved value to simulate reloading the app.
    const persisted = new Map(saved);
    useSettingsStore.getState().resetTogglesToDefaults();
    saved = persisted;
    await act(async () => {
      await useSettingsStore.persist.rehydrate();
    });
    expect(useSettingsStore.getState().getToggle(id)).toBe(!initial);

    await openSettings();
    if (id === "intranet-local-backup-only") await fireEvent.press(screen.getByTestId("settings-advanced-toggle"));
    expect(screen.getByTestId(toggleId).props.value).toBe(!initial);
    await fireEvent.press(screen.getByTestId("settings-row-" + id));
    expect(screen.getByTestId(toggleId).props.value).toBe(initial);
  });
});

describe("Settings layout on narrow screens", () => {
  it.each([320, 360])("wraps controls and keeps horizontal rows shrinkable at %i px", async (width) => {
    await act(async () => {
      Dimensions.set({
        window: { ...originalWindow, width },
        screen: { ...originalScreen, width },
      });
    });
    await openSettings();
    await fireEvent.press(screen.getByTestId("settings-advanced-toggle"));

    const chipGroups = [
      screen.getAllByTestId(/^auto-lock-timeout-/),
      screen.getAllByTestId(/^app-lock-limit-\d+$/),
      screen.getAllByTestId(/^auto-lock-idle-/),
    ];
    expect(chipGroups[0]).toHaveLength(5);
    expect(chipGroups[1].length).toBeGreaterThan(0);
    for (const group of chipGroups) {
      let parent = (group[0] as unknown as HostNode).parent;
      while (parent && flat(parent.props.style).flexWrap !== "wrap") parent = parent.parent;
      expect(parent).not.toBeNull();
      expect(flat(parent!.props.style).flexDirection).toBe("row");
      for (const chip of group) expect(contains(parent!, chip as unknown as HostNode)).toBe(true);
      // The chips themselves must share a wrapping parent, not rely only on an outer row.
      let direct = (group[0] as unknown as HostNode).parent;
      while (direct && (group.some((chip) => !contains(direct!, chip as unknown as HostNode)))) direct = direct.parent;
      expect(direct).not.toBeNull();
      expect(flat(direct!.props.style).flexWrap).toBe("wrap");
    }

    const limitRow = node("app-lock-limit-row");
    expect(flat(limitRow.props.style).flexWrap).toBe("wrap");
    const erase = screen.getByText("Erase data after wrong PINs") as unknown as HostNode;
    expectShrinkable(erase, limitRow);

    const footer = node("settings-crash-footer");
    expect(flat(footer.props.style).flexWrap).toBe("wrap");
    expectShrinkable(node("settings-crash-count"), footer);
    expect(contains(footer, node("settings-crash-export-btn"))).toBe(true);
    expect(contains(footer, node("settings-crash-clear-btn"))).toBe(true);

    const federation = node("federation-status-card");
    const federationTitle = node("federation-status-title");
    expect(flat(federationTitle.props.style)).toEqual(expect.objectContaining({ flexShrink: 1, minWidth: 0 }));
    const badge = node("federation-enabled-badge");
    expect(flat(badge.props.style)).toEqual(expect.objectContaining({ flexShrink: 1, maxWidth: "100%" }));
    expect(flat(federationTitle.parent!.props.style).flexWrap).toBe("wrap");
    expect(contains(federation, badge)).toBe(true);

    for (const item of settingsSections.flatMap((s) => s.items)) {
      const settingsRow = node("settings-row-" + item.id);
      expect(flat(settingsRow.props.style).flexDirection).toBe("row");
      const label = descendants(settingsRow).find((n) => textOf(n) === item.title && typeof n.type === "string" && /text/i.test(n.type));
      expect(label).toBeDefined();
      expectShrinkable(label!, settingsRow);
    }

    for (const id of [
      "settings-change-pin-row",
      "settings-duress-row",
      "settings-devices-row",
      "settings-link-device-row",
      "settings-mesh-open-diagnostics",
      "settings-group-add-policy-everyone",
      "settings-group-add-policy-contacts",
      "settings-group-add-policy-nobody",
      "settings-export-data-button",
      "settings-delete-account-button",
      "settings-logout-button",
    ]) {
      expectHorizontalInner(id);
    }

    for (const [cardId, labels] of [
      ["settings-group-add-policy-card", ["Who can add me to groups", "Everyone", "Contacts only", "Nobody"]],
      ["account-data-card", ["Account & Privacy Data", "Export My Data", "Delete Account"]],
      ["settings-logout-button", ["Log out"]],
    ] as const) {
      const boundary = node(cardId);
      for (const label of labels) {
        const text = descendants(boundary).find((n) => /text/i.test(String(n.type)) && textOf(n) === label);
        expect(text).toBeDefined();
        expectShrinkable(text!, boundary);
      }
    }

    await fireEvent.press(screen.getByTestId("settings-group-add-policy-contacts"));
    expect(useSettingsStore.getState().groupAddPolicy).toBe("contacts");
    const policy = node("settings-group-add-policy-card");
    const autoBlock = descendants(policy).find((n) => /text/i.test(String(n.type)) && textOf(n) === "Also block disallowed adders");
    expect(autoBlock).toBeDefined();
    expectShrinkable(autoBlock!, policy);

    await fireEvent.press(screen.getByTestId("settings-mesh-master-toggle"));
    const actions = node("settings-mesh-warning-actions");
    expect(flat(actions.props.style)).toEqual(expect.objectContaining({ flexDirection: "row", flexWrap: "wrap" }));
    await fireEvent.press(screen.getByTestId("settings-mesh-warning-cancel"));
    expect(screen.queryByTestId("settings-mesh-warning")).toBeNull();

    await fireEvent.press(screen.getByTestId("settings-mesh-master-toggle"));
    await fireEvent.press(screen.getByTestId("settings-mesh-warning-confirm"));
    await waitFor(() => expect(screen.getByTestId("settings-mesh-transport-lan")).toBeTruthy());
    const transports = screen.getAllByTestId(/^settings-mesh-transport-/);
    expect(transports.length).toBeGreaterThanOrEqual(5);
    for (const id of new Set(transports.map((t) => String(t.props.testID)))) expectHorizontalInner(id);
  });

  it("renders a wrapping crash report footer for an isolated report collection", async () => {
    const reports = Array.from({ length: 2 + Math.floor(Math.random() * 5) }, () => ({
      id: randomId("crash"),
      timestamp: new Date().toISOString(),
      name: "Error",
      message: randomId("message"),
      stack: "",
      appVersion: "1.0.0",
      platform: "android" as const,
      source: "error-boundary" as const,
    }));
    const reporter = {
      getCrashReports: jest.fn(async () => reports),
      clearCrashReports: jest.fn(async () => undefined),
      exportCrashReportsJson: jest.fn(async () => JSON.stringify(reports)),
    };
    await render(<CrashReportsCard reporter={reporter as never} />);
    await waitFor(() => {
      expect(screen.getByTestId("settings-crash-count").props.children).toBe(reports.length + " saved crashes");
    });
    const footer = node("settings-crash-footer");
    expect(flat(footer.props.style).flexWrap).toBe("wrap");
    const actions = node("settings-crash-export-btn").parent!;
    let wrapping: HostNode | null = actions;
    while (wrapping && wrapping !== footer && flat(wrapping.props.style).flexWrap !== "wrap") wrapping = wrapping.parent;
    expect(wrapping).not.toBeNull();
    expect(wrapping).not.toBe(footer);
    expect(flat(wrapping!.props.style)).toEqual(expect.objectContaining({ flexShrink: 1, minWidth: 0, maxWidth: "100%" }));
  });
});
