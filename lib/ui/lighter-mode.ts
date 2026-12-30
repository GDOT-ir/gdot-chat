/**
 * Lighter mode: one place that decides whether animations are reduced and whether
 * the lighter interface (no shadows, no blur, fewer previews) is on.
 *
 * The saved switch keeps the old "fast-mode" id so existing settings and backups still apply.
 * System "remove animations" reduces animations even when the switch is off.
 * It does not turn on the lighter interface by itself.
 */
import { useEffect, useState } from "react";
import { AccessibilityInfo } from "react-native";

import { useSettingsStore } from "@/stores/settings-store";

export const LIGHTER_MODE_TOGGLE_ID = "fast-mode";

export type LighterModeState = {
  /** Saved switch. */
  switchOn: boolean;
  /** Phone accessibility setting that asks apps to remove animations. */
  systemReduceMotion: boolean;
  /** Switch or system setting. */
  reduceAnimations: boolean;
  /** Switch only: no shadows, no blur, fewer list previews. */
  lighterInterface: boolean;
};

export function resolveLighterMode(switchOn: boolean, systemReduceMotion: boolean): LighterModeState {
  return {
    switchOn,
    systemReduceMotion,
    reduceAnimations: switchOn || systemReduceMotion,
    lighterInterface: switchOn,
  };
}

export function useLighterMode(): LighterModeState {
  const switchOn = useSettingsStore((state) => state.toggles[LIGHTER_MODE_TOGGLE_ID] === true);
  const [systemReduceMotion, setSystemReduceMotion] = useState(false);

  useEffect(() => {
    let alive = true;
    void AccessibilityInfo.isReduceMotionEnabled()
      .then((enabled) => {
        if (alive) setSystemReduceMotion(enabled);
      })
      .catch(() => undefined);
    const sub = AccessibilityInfo.addEventListener("reduceMotionChanged", (enabled) => {
      setSystemReduceMotion(enabled);
    });
    return () => {
      alive = false;
      sub.remove();
    };
  }, []);

  return resolveLighterMode(switchOn, systemReduceMotion);
}

export const LIGHTER_LIST_DRAW_DISTANCE = 120;
export const NORMAL_LIST_DRAW_DISTANCE = 280;

export function listDrawDistance(lighterInterface: boolean): number {
  return lighterInterface ? LIGHTER_LIST_DRAW_DISTANCE : NORMAL_LIST_DRAW_DISTANCE;
}

export const NO_SHADOW = {
  shadowOpacity: 0,
  shadowRadius: 0,
  elevation: 0,
} as const;

/**
 * Whether a chat video may start by itself.
 * Lighter mode forces this off without changing the saved preference.
 */
export function videoAutoplayAllowed(savedPreference: boolean, lighterInterface: boolean): boolean {
  return savedPreference && !lighterInterface;
}
