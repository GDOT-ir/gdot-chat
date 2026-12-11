/**
 * SQLite keeps side files next to the database: `-wal` / `-shm` in WAL mode, `-journal` in
 * rollback mode. expo-sqlite's `deleteDatabaseAsync` removes only the main file. A `-wal` left
 * behind (the app was killed while unlocked, so the log was never checkpointed) would be
 * replayed into the NEXT database created under the same name, corrupting it — and it holds
 * (encrypted) recent pages a wipe is meant to remove. So a delete removes these too.
 */
export const SQLITE_SIDECAR_SUFFIXES = ["-wal", "-shm", "-journal"] as const;

/** `file://` URIs of the side files of `dbName` inside `directory` (a path or a file:// URI). */
export function sqliteSidecarUris(directory: string, dbName: string): string[] {
  const base = directory.startsWith("file://") ? directory : `file://${directory}`;
  const dir = base.endsWith("/") ? base.slice(0, -1) : base;
  return SQLITE_SIDECAR_SUFFIXES.map((s) => `${dir}/${dbName}${s}`);
}

/** Removes the side files of a database; resolves to how many existed. Never throws. */
export type SqliteSidecarRemover = (dbName: string) => Promise<number>;
