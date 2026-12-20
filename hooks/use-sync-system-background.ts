import * as SystemUI from "expo-system-ui";
import { useEffect } from "react";

/**
 * Syncs the native root window background (Android/iOS) with the active theme background
 * so app startup and screen transitions never flash an unthemed background color.
 */
export async function syncSystemBackgroundColor(backgroundColor: string): Promise<void> {
  try {
    await SystemUI.setBackgroundColorAsync(backgroundColor);
  } catch {
    // Ignore on unsupported environments (e.g. web or test runners without native SystemUI).
  }
}

export function useSyncSystemBackground(backgroundColor: string): void {
  useEffect(() => {
    void syncSystemBackgroundColor(backgroundColor);
  }, [backgroundColor]);
}
