/**
 * FEAT-37: Profile-scoped AsyncStorage adapter for non-sensitive UI preference stores
 * (settings, media, theme, composer). Every key is prefixed with the active profile's
 * AsyncStorage namespace (gdot.prefs.* for default, gdot.prefs.p.<profileId>.* for others)
 * so preferences never leak across profiles and wipeProfileStorage removes only that profile.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import type { StateStorage } from "zustand/middleware";

import { activeNames } from "@/lib/servers/active-profile";

export const PROFILE_PREFS_PREFIX = "gdot.prefs.";

export const PROFILE_PREF_KEYS = Object.freeze({
  settings: "settings_v1",
  media: "media_v1",
  theme: "theme_v1",
  composer: "composer_v1",
});

export function resolveProfilePrefName(
  name: string,
  prefix: string = activeNames().asyncPrefix(PROFILE_PREFS_PREFIX),
): string {
  return prefix + name;
}

export const profilePrefsStorage: StateStorage = {
  getItem: (name: string) => AsyncStorage.getItem(resolveProfilePrefName(name)),
  setItem: (name: string, value: string) =>
    AsyncStorage.setItem(resolveProfilePrefName(name), value),
  removeItem: (name: string) => AsyncStorage.removeItem(resolveProfilePrefName(name)),
};
