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
type FsDir = { uri: string; exists: boolean; create(): void };

const EXPORT_TMP_DIR = "gdot-account-export";

/**
 * SEC-22: writes the JSON account export to a temporary cache file and opens the
 * native share/save sheet via expo-sharing, falling back to RN Share.share when
 * file sharing is unavailable (for example on web).
 */
export const accountExportFileIo: AccountExportFileIo = {
  async shareJsonFile(filename: string, json: string): Promise<void> {
    const canShareFile = await Sharing.isAvailableAsync().catch(() => false);
    if (!canShareFile) {
      await Share.share({ title: filename, message: json });
      return;
    }

    const dir = new Directory(Paths.cache, EXPORT_TMP_DIR) as unknown as FsDir;
    if (!dir.exists) dir.create();

    const safe = filename.replace(/[^A-Za-z0-9._-]/g, "_");
    const file = new File(Paths.cache, EXPORT_TMP_DIR, safe) as unknown as FsFile;
    if (file.exists) file.delete();
    file.create();
    file.write(json);

    await Sharing.shareAsync(file.uri, {
      mimeType: "application/json",
      dialogTitle: "Export my GDOT Chat data",
      UTI: "public.json",
    });
  },
};
