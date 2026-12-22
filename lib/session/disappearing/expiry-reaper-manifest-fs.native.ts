import { File, Paths } from "expo-file-system";

import { bytesToText, textToBytes } from "@/lib/crypto/encoding";

import type { IExpiryManifestStorage } from "./expiry-reaper-manifest";

type NativeFsFile = {
  uri: string;
  exists: boolean;
  size: number | null;
  create(): void;
  delete(): void;
  open(): {
    offset: number | null;
    readBytes(length: number): Uint8Array;
    writeBytes(bytes: Uint8Array): void;
    close(): void;
  };
};

function normalizeFsPath(uri: string): string {
  return uri.startsWith("file://") ? decodeURIComponent(uri.slice("file://".length)) : uri;
}

/**
 * Native expo-file-system storage for the PII-free expiry reaper manifest under Documents/.
 * Overwrites old bytes with zeroes before replacing so shredded keys are wiped from disk.
 */
export function createExpiryManifestStorage(fileName: string): IExpiryManifestStorage {
  const file = new File(Paths.document, fileName) as unknown as NativeFsFile;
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
        const handle = file.open();
        try {
          handle.offset = 0;
          const bytes = handle.readBytes(size);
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
            const zeroHandle = file.open();
            try {
              zeroHandle.offset = 0;
              zeroHandle.writeBytes(new Uint8Array(oldSize));
            } finally {
              zeroHandle.close();
            }
          }
          file.delete();
        }
        file.create();
        const handle = file.open();
        try {
          handle.offset = 0;
          handle.writeBytes(nextBytes);
        } finally {
          handle.close();
        }
      } catch {
        /* best-effort on restricted FS */
      }
    },
  };
}
