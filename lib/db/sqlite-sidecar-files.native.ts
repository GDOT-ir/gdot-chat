import { File } from "expo-file-system";
import * as SQLite from "expo-sqlite";

import { sqliteSidecarUris, type SqliteSidecarRemover } from "./sqlite-sidecar-paths";

type NativeFsFile = { exists: boolean; delete: () => void };

/** Delete `-wal` / `-shm` / `-journal` of `dbName` in expo-sqlite's default directory. */
export const removeSqliteSidecarFiles: SqliteSidecarRemover = async (dbName) => {
  const dir: unknown = (SQLite as { defaultDatabaseDirectory?: unknown }).defaultDatabaseDirectory;
  if (typeof dir !== "string" || dir.length === 0) return 0;
  let removed = 0;
  for (const uri of sqliteSidecarUris(dir, dbName)) {
    try {
      const f = new File(uri) as unknown as NativeFsFile;
      if (f.exists) {
        f.delete();
        removed++;
      }
    } catch {
      /* best effort: a file we cannot remove must not fail the wipe */
    }
  }
  return removed;
};
