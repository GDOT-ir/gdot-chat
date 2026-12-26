import { PROFILE_PREF_KEYS, profilePrefsStorage } from "@/lib/storage/profile-prefs-storage";
import type { Theme } from "@react-navigation/native";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { useShallow } from "zustand/react/shallow";

import {
  APP_THEMES,
  buildNavigationTheme,
  DEFAULT_THEME_ID,
  resolveThemeColors,
  toLegacyColors,
  type AppColorScheme,
  type ThemeId,
} from "@/constants/theme";

const STORAGE_KEY = PROFILE_PREF_KEYS.theme;

function isValidThemeId(value: unknown): value is ThemeId {
  return typeof value === "string" && APP_THEMES.some((t) => t.id === value);
}

/** Parses both Zustand persist JSON and plain-string values stored under the profile-scoped theme key. */
export function parseStoredThemeId(raw: string | null): ThemeId | null {
  if (!raw) return null;
  if (isValidThemeId(raw)) return raw;
  try {
    const parsed = JSON.parse(raw) as { state?: { themeId?: unknown } };
    const candidate = parsed?.state?.themeId;
    return isValidThemeId(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

type ThemeState = {
  themeId: ThemeId;
  ready: boolean;
  mode: "light" | "dark";
};

type ThemeActions = {
  setThemeId: (id: ThemeId) => void;
  initializeTheme: () => Promise<void>;
  setSystemMode: (mode: "light" | "dark") => void;
};

type ThemeStore = ThemeState & ThemeActions;

export const useThemeStore = create<ThemeStore>()(
  persist(
    (set) => ({
      themeId: DEFAULT_THEME_ID,
      ready: false,
      mode: "light",

      initializeTheme: async () => {
        try {
          const raw = await profilePrefsStorage.getItem(STORAGE_KEY);
          const stored = parseStoredThemeId(raw);
          if (stored) {
            set({ themeId: stored, ready: true });
          } else {
            set({ ready: true });
          }
        } catch {
          set({ ready: true });
        }
      },

      setThemeId: (id: ThemeId) => {
        set({ themeId: id });
      },

      setSystemMode: (mode: "light" | "dark") => {
        set({ mode });
      },
    }),
    {
      name: STORAGE_KEY,
      storage: createJSONStorage(() => profilePrefsStorage),
      partialize: (state) => ({
        themeId: state.themeId,
      }),
    },
  ),
);

export const selectColors = (state: ThemeStore): AppColorScheme => {
  return resolveThemeColors(state.themeId, state.mode);
};

export const selectLegacyColors = (state: ThemeStore) => {
  return toLegacyColors(selectColors(state));
};

export const selectNavigationTheme = (state: ThemeStore): Theme => {
  return buildNavigationTheme(state.mode, selectColors(state));
};

export const useColors = () => useThemeStore(useShallow(selectColors));
export const useLegacyColors = () => useThemeStore(useShallow(selectLegacyColors));
/** Prefer useMemo(() => buildNavigationTheme(mode, colors), [mode, colors]) in UI. */
export const useNavigationTheme = () => useThemeStore(useShallow(selectNavigationTheme));
