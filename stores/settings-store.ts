import { PROFILE_PREF_KEYS, profilePrefsStorage } from "@/lib/storage/profile-prefs-storage";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { settingsSections } from "@/constants/profile-data";
import { DEFAULT_STATUS_VISIBILITY, type StatusVisibility } from "@/lib/status/pir-status-types";
import { resolveLocale, setActiveLocale, type LanguagePreference } from "@/lib/i18n";

/** Privacy toggle: send and display 1:1 read receipts (Signal-style mutual opt-out, default on). */
export const READ_RECEIPTS_TOGGLE_ID = "read-receipts";

/** FEAT-29 Option 3: Who can add me to groups. */
export type GroupAddPolicy = "everyone" | "contacts" | "nobody";

/** Opt-in toggle: send PII-scrubbed crash reports to self-hosted GlitchTip when DSN is set (default off). */
export const CRASH_TELEMETRY_TOGGLE_ID = "crash-telemetry";

export function isCrashTelemetryEnabled(toggles: Record<string, boolean>): boolean {
  return toggles[CRASH_TELEMETRY_TOGGLE_ID] === true;
}

function defaultTogglesFromProfile(): Record<string, boolean> {
  const out: Record<string, boolean> = {
    [READ_RECEIPTS_TOGGLE_ID]: true,
    [CRASH_TELEMETRY_TOGGLE_ID]: false,
  };
  for (const section of settingsSections) {
    for (const item of section.items) {
      if (item.hasToggle && typeof item.enabled === "boolean") {
        out[item.id] = item.enabled;
      }
    }
  }
  return out;
}

export type AcceptedLegalVersions = {
  privacyVersion: string;
  termsVersion: string;
  acceptedAtMs: number;
};

type SettingsState = {
  /** Toggle rows keyed by `SettingsItem.id` (e.g. notifications, fast-mode). */
  toggles: Record<string, boolean>;
  /** Non-sensitive record of the legal document versions accepted during sign-up. */
  acceptedLegalVersions: AcceptedLegalVersions | null;
  /** FEAT-29 Option 3: Who can add me to groups (default everyone). */
  groupAddPolicy: GroupAddPolicy;
  /** FEAT-29 Option 3: Automatically block someone when auto-leaving a disallowed group add. */
  autoBlockDisallowedGroupAdder: boolean;
  /** UI language preference ("system" | "en" | "fa"). */
  languagePreference: LanguagePreference;
  onlineStatusVisibility: StatusVisibility;
};

type SettingsActions = {
  setToggle: (id: string, enabled: boolean) => void;
  getToggle: (id: string) => boolean;
  recordLegalAcceptance: (privacyVersion: string, termsVersion: string, acceptedAtMs?: number) => void;
  setGroupAddPolicy: (policy: GroupAddPolicy) => void;
  setAutoBlockDisallowedGroupAdder: (enabled: boolean) => void;
  setLanguagePreference: (pref: LanguagePreference) => void;
  setOnlineStatusVisibility: (vis: StatusVisibility) => void;
  resetTogglesToDefaults: () => void;
};

type SettingsStore = SettingsState & SettingsActions;

export const useSettingsStore = create<SettingsStore>()(
  persist(
    (set, get) => ({
      toggles: defaultTogglesFromProfile(),
      acceptedLegalVersions: null,
      groupAddPolicy: "everyone",
      autoBlockDisallowedGroupAdder: false,
      languagePreference: "system",
      onlineStatusVisibility: DEFAULT_STATUS_VISIBILITY,

      setToggle: (id: string, enabled: boolean) => {
        set((state) => ({
          toggles: { ...state.toggles, [id]: enabled },
        }));
      },

      getToggle: (id: string) => {
        const v = get().toggles[id];
        if (typeof v === "boolean") return v;
        return defaultTogglesFromProfile()[id] ?? false;
      },

      recordLegalAcceptance: (privacyVersion: string, termsVersion: string, acceptedAtMs = Date.now()) => {
        set({
          acceptedLegalVersions: { privacyVersion, termsVersion, acceptedAtMs },
        });
      },

      setGroupAddPolicy: (policy: GroupAddPolicy) => {
        set({ groupAddPolicy: policy });
      },

      setAutoBlockDisallowedGroupAdder: (enabled: boolean) => {
        set({ autoBlockDisallowedGroupAdder: enabled });
      },

      setLanguagePreference: (pref: LanguagePreference) => {
        set({ languagePreference: pref });
        setActiveLocale(resolveLocale(pref));
      },



      setOnlineStatusVisibility: (vis: StatusVisibility) => {
        set({ onlineStatusVisibility: vis });
      },

      resetTogglesToDefaults: () => {
        set({
          toggles: defaultTogglesFromProfile(),
          groupAddPolicy: "everyone",
          autoBlockDisallowedGroupAdder: false,
          languagePreference: "system",
          onlineStatusVisibility: DEFAULT_STATUS_VISIBILITY,
        });
        setActiveLocale(resolveLocale("system"));
      },
    }),
    {
      name: PROFILE_PREF_KEYS.settings,
      version: 2,
      storage: createJSONStorage(() => profilePrefsStorage),
      migrate: (persisted) => {
        if (!persisted || typeof persisted !== "object") return persisted as SettingsState;
        const copy = { ...(persisted as Record<string, unknown>) };
        delete copy.crashTelemetryDsn;
        return copy as unknown as SettingsState;
      },
      partialize: (state) => ({
        toggles: state.toggles,
        acceptedLegalVersions: state.acceptedLegalVersions,
        groupAddPolicy: state.groupAddPolicy,
        autoBlockDisallowedGroupAdder: state.autoBlockDisallowedGroupAdder,
        languagePreference: state.languagePreference,
        onlineStatusVisibility: state.onlineStatusVisibility,
      }),
    },
  ),
);
