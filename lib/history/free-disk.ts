/**
 * Phase 3 round 1b (M0): free space on this phone, for the history-transfer space check.
 * expo-file-system 19: Paths.availableDiskSpace (bytes). Null when it cannot be read.
 */
import { Paths } from "expo-file-system";

export async function freeDiskBytes(): Promise<number | null> {
  try {
    const n = Paths.availableDiskSpace;
    return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}
