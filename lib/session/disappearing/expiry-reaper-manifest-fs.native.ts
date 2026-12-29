import { File, Paths, type FileHandle } from "expo-file-system";

import { bytesToText, textToBytes } from "@/lib/crypto/encoding";

import type { IExpiryManifestStorage } from "./expiry-reaper-manifest";

function normalizeFsPath(uri: string): string {
  return uri.startsWith("file://") ? decodeURIComponent(uri.slice("file://".length)) : uri;
}

/**
 * Native expo-file-system storage for the PII-free expiry reaper manifest under Documents/.
 * Overwrites old bytes with zeroes before replacing so shredded keys are wiped from disk.
 */
export function createExpiryManifestStorage(fileName: string): IExpiryManifestStorage {
  const file = new File(Paths.document, fileName);
  const fsPath = normalizeFsPath(file.uri);

  return {
    path(): string {
      return fsPath;
    },
    async read(): Promise<string | null> {
      try {
        if (!file.exists) return null;
        const size = file.size ?? 0;
        if (size <= 0) return null;
        const handle: FileHandle = file.open();
        try {
          handle.offset = 0;
          const bytes = await handle.readBytes(size);
          return bytesToText(bytes);
        } finally {
          handle.close();
        }
      } catch {
        return null;
      }
    },
    async write(json: string): Promise<void> {
      const nextBytes = textToBytes(json);
      try {
        if (file.exists) {
          const oldSize = file.size ?? 0;
          if (oldSize > 0) {
            const zeroHandle: FileHandle = file.open();
            try {
              zeroHandle.offset = 0;
              await zeroHandle.writeBytes(new Uint8Array(oldSize));
            } finally {
              zeroHandle.close();
            }
          }
          file.delete();
        }
        file.create();
        const handle: FileHandle = file.open();
        try {
          handle.offset = 0;
          await handle.writeBytes(nextBytes);
        } finally {
          handle.close();
        }
      } catch {
        /* best-effort on restricted FS */
      }
    },
  };
}
