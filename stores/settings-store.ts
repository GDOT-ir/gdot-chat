import AsyncStorage from "@react-native-async-storage/async-storage";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { settingsSections } from "@/constants/profile-data";

/** Privacy toggle: send and display 1:1 read receipts (Signal-style mutual opt-out, default on). */
export const READ_RECEIPTS_TOGGLE_ID = "read-receipts";

/** Opt-in toggle: send PII-scrubbed crash reports to self-hosted GlitchTip when DSN is set (default off). */
export const CRASH_TELEMETRY_TOGGLE_ID = "crash-telemetry";

/** Storage/config key identifier for optional self-hosted GlitchTip DSN. */
export const CRASH_TELEMETRY_DSN_KEY = "crash-telemetry-dsn";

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
  /** Optional HTTPS DSN for a self-hosted GlitchTip / Sentry-compatible collector. */
  crashTelemetryDsn: string;
  /** Non-sensitive record of the legal document versions accepted during sign-up. */
  acceptedLegalVersions: AcceptedLegalVersions | null;
};

type SettingsActions = {
  setToggle: (id: string, enabled: boolean) => void;
  getToggle: (id: string) => boolean;
  setCrashTelemetryDsn: (dsn: string) => void;
  recordLegalAcceptance: (privacyVersion: string, termsVersion: string, acceptedAtMs?: number) => void;
  resetTogglesToDefaults: () => void;
};

type SettingsStore = SettingsState & SettingsActions;

export const useSettingsStore = create<SettingsStore>()(
  persist(
    (set, get) => ({
      toggles: defaultTogglesFromProfile(),
      crashTelemetryDsn: "",
      acceptedLegalVersions: null,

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

      setCrashTelemetryDsn: (dsn: string) => {
        set({ crashTelemetryDsn: dsn.trim() });
      },

      recordLegalAcceptance: (privacyVersion: string, termsVersion: string, acceptedAtMs = Date.now()) => {
        set({
          acceptedLegalVersions: { privacyVersion, termsVersion, acceptedAtMs },
        });
      },

      resetTogglesToDefaults: () => {
        set({ toggles: defaultTogglesFromProfile(), crashTelemetryDsn: "" });
      },
    }),
    {
      name: "smash_settings_v1",
      storage: createJSONStorage(() => AsyncStorage),
      partialize: (state) => ({
        toggles: state.toggles,
        crashTelemetryDsn: state.crashTelemetryDsn,
        acceptedLegalVersions: state.acceptedLegalVersions,
      }),
    },
  ),
);
