/**
 * Phase 3 round 3 — the backup file on this phone (expo-file-system 19, expo-sharing,
 * expo-document-picker). Kept out of the pure modules so they stay testable in Node.
 *
 *   cache/gdot-backup-tmp/   files being written / shared, and picked files to restore
 *                            (wiped on every start and when the backup screens close)
 *   document/gdot-backups/   backups the user chose to keep in the app ("local_save")
 */
import * as DocumentPicker from "expo-document-picker";
import { Directory, File, Paths } from "expo-file-system";
import * as Sharing from "expo-sharing";

import { openExistingFile } from "@/lib/media/chunk-file";
import type { RandomAccessFile } from "@/lib/media/random-access-file";

import { BACKUP_FILE_EXT, BACKUP_MIME } from "./backup-crypto";
import type { BackupDestinationIo } from "./backup-destinations";
import type { BackupFilesIo, BackupTempFile } from "./backup-service";

type FsHandle = { offset: number | null; writeBytes(b: Uint8Array): void; close(): void };
type FsFile = { uri: string; name?: string; exists: boolean; size: number | null; create(): void; delete(): void; open(): FsHandle; move(to: unknown): void; copy(to: unknown): void };
type FsDir = { uri: string; exists: boolean; create(): void; delete(): void; list(): unknown[] };

const TMP = "gdot-backup-tmp";
const SAVED = "gdot-backups";

function dir(base: unknown, name: string): FsDir {
  const d = new Directory(base as never, name) as unknown as FsDir;
  if (!d.exists) d.create();
  return d;
}

function safeName(name: string): string {
  const n = name.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);
  return n.endsWith("." + BACKUP_FILE_EXT) ? n : n + "." + BACKUP_FILE_EXT;
}

export async function createTempBackupFile(name: string): Promise<BackupTempFile> {
  dir(Paths.cache, TMP);
  const f = new File(Paths.cache, TMP, safeName(name)) as unknown as FsFile;
  if (f.exists) f.delete();
  f.create();
  const h = f.open();
  let open = true;
  return {
    uri: f.uri,
    sink: {
      async write(bytes: Uint8Array) {
        h.writeBytes(bytes);
      },
      async close() {
        if (open) {
          open = false;
          h.close();
        }
      },
    },
  };
}

export async function openBackupFile(uri: string): Promise<RandomAccessFile> {
  return openExistingFile(uri);
}

export async function deleteBackupFile(uri: string): Promise<void> {
  try {
    const f = new File(uri) as unknown as FsFile;
    if (f.exists) f.delete();
  } catch {
    /* ignore */
  }
}

/** Remove every temporary backup file (start-up, screen closed). */
export async function wipeTempBackups(): Promise<void> {
  try {
    const d = new Directory(Paths.cache, TMP) as unknown as FsDir;
    if (d.exists) d.delete();
  } catch {
    /* ignore */
  }
}

export type SavedBackup = { uri: string; name: string; size: number };

export async function listSavedBackups(): Promise<SavedBackup[]> {
  try {
    const d = new Directory(Paths.document, SAVED) as unknown as FsDir;
    if (!d.exists) return [];
    const out: SavedBackup[] = [];
    for (const x of d.list()) {
      const f = x as FsFile;
      if (!f || typeof f.uri !== "string" || !f.uri.endsWith("." + BACKUP_FILE_EXT)) continue;
      out.push({ uri: f.uri, name: f.name ?? f.uri.split("/").pop() ?? "backup", size: f.size ?? 0 });
    }
    return out.sort((a, b) => (a.name < b.name ? 1 : -1));
  } catch {
    return [];
  }
}

async function saveLocal(uri: string, name: string): Promise<string> {
  dir(Paths.document, SAVED);
  const dest = new File(Paths.document, SAVED, safeName(name)) as unknown as FsFile;
  if (dest.exists) dest.delete();
  const src = new File(uri) as unknown as FsFile;
  src.move(dest);
  return (src as FsFile).uri;
}

async function share(uri: string, _name: string): Promise<void> {
  if (!(await Sharing.isAvailableAsync())) throw new Error("Sharing is not available on this phone.");
  await Sharing.shareAsync(uri, { mimeType: BACKUP_MIME, dialogTitle: "Save your chat backup", UTI: "public.data" });
}

export const backupDestinationIo: BackupDestinationIo = { share, saveLocal, deleteFile: deleteBackupFile };

export const backupFilesIo: BackupFilesIo = { createTemp: createTempBackupFile, open: openBackupFile, deleteFile: deleteBackupFile };

/** Let the user pick a backup file; it is copied into the temporary folder. Null if cancelled. */
export async function pickBackupFile(): Promise<{ uri: string; name: string; size: number } | null> {
  const res = await DocumentPicker.getDocumentAsync({ type: "*/*", copyToCacheDirectory: true, multiple: false });
  if (res.canceled || !res.assets?.length) return null;
  const a = res.assets[0]!;
  return { uri: a.uri, name: a.name ?? "backup", size: a.size ?? 0 };
}
