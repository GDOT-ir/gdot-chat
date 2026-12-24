import { Directory, File, Paths } from "expo-file-system";
import * as Sharing from "expo-sharing";
import { Share } from "react-native";

import type { AccountExportFileIo } from "./account-lifecycle";

type FsFile = {
  uri: string;
  exists: boolean;
  create(): void;
  write(contents: string): void;
  delete(): void;
};
type FsDir = { uri: string; exists: boolean; create(): void; delete(): void };

export const ACCOUNT_EXPORT_TMP_DIR = "gdot-account-export";

/**
 * SEC-27: deletes the plaintext GDPR export temp directory (cache/gdot-account-export/) and
 * everything in it. A clean no-op when the directory does not exist. Real delete errors propagate
 * so destructive sign-out can record them; callers that must not fail (startup sweep) catch.
 */
export async function clearAccountExportCache(): Promise<void> {
  const dir = new Directory(Paths.cache, ACCOUNT_EXPORT_TMP_DIR) as unknown as FsDir;
  if (!dir.exists) return;
  dir.delete();
}

/** Best-effort removal of one shared export file, then of the temp dir once it is empty. */
function deleteSharedExportFile(file: FsFile): void {
  try {
    if (file.exists) file.delete();
  } catch {
    /* best-effort: never mask the share result */
  }
  try {
    const dir = new Directory(Paths.cache, ACCOUNT_EXPORT_TMP_DIR) as unknown as FsDir & { list?: () => unknown[] };
    if (!dir.exists) return;
    // Only remove the directory when nothing else is left in it.
    if (typeof dir.list === "function" && dir.list().length > 0) return;
    dir.delete();
  } catch {
    /* best-effort */
  }
}

/**
 * SEC-22: writes the JSON account export to a temporary cache file and opens the
 * native share/save sheet via expo-sharing, falling back to RN Share.share when
 * file sharing is unavailable (for example on web).
 *
 * SEC-27: the plaintext temp file is deleted as soon as the share sheet settles
 * (saved, shared, cancelled, or failed).
 */
export const accountExportFileIo: AccountExportFileIo = {
  async shareJsonFile(filename: string, json: string): Promise<void> {
    const canShareFile = await Sharing.isAvailableAsync().catch(() => false);
    if (!canShareFile) {
      await Share.share({ title: filename, message: json });
      return;
    }

    const dir = new Directory(Paths.cache, ACCOUNT_EXPORT_TMP_DIR) as unknown as FsDir;
    if (!dir.exists) dir.create();

    const safe = filename.replace(/[^A-Za-z0-9._-]/g, "_");
    const file = new File(Paths.cache, ACCOUNT_EXPORT_TMP_DIR, safe) as unknown as FsFile;
    try {
      if (file.exists) file.delete();
      file.create();
      file.write(json);

      await Sharing.shareAsync(file.uri, {
        mimeType: "application/json",
        dialogTitle: "Export my GDOT Chat data",
        UTI: "public.json",
      });
    } finally {
      deleteSharedExportFile(file);
    }
  },
};
