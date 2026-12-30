/**
 * Measures how much space Gdot Chat uses on this phone, plus free and total device space.
 * Directory walks yield between batches so a large media folder does not block the screen.
 */
import { Directory, File, Paths } from "expo-file-system";

export type StorageUsage = {
  appBytes: number;
  freeBytes: number;
  totalBytes: number;
};

export function formatStorageSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "Not checked";
  if (bytes < 1024) return Math.round(bytes) + " B";
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = value >= 10 ? 0 : 1;
  return value.toFixed(digits) + " " + units[unit];
}

async function directorySize(dir: Directory): Promise<number> {
  if (!dir.exists) return 0;
  let total = 0;
  const stack: Directory[] = [dir];
  let steps = 0;
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: (Directory | File)[] = [];
    try {
      entries = current.list();
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry instanceof Directory) {
        stack.push(entry);
      } else {
        total += entry.size ?? 0;
      }
      steps += 1;
      if (steps % 40 === 0) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }
  }
  return total;
}

export async function measureAppStorage(): Promise<StorageUsage> {
  const [documents, cache] = await Promise.all([
    directorySize(Paths.document),
    directorySize(Paths.cache),
  ]);
  const freeBytes = Paths.availableDiskSpace;
  const totalBytes = Paths.totalDiskSpace;
  if (!Number.isFinite(freeBytes) || !Number.isFinite(totalBytes) || totalBytes <= 0) {
    throw new Error("disk space unavailable");
  }
  return { appBytes: documents + cache, freeBytes, totalBytes };
}
