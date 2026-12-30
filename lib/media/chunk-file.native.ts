import { Directory, File, Paths } from "expo-file-system";

import { activeNames } from "@/lib/servers/active-profile";

import { MEDIA_AT_REST_EXT } from "./media-at-rest";
import type { RandomAccessFile } from "./random-access-file";
import type { VaultFileAccess } from "./media-playback-vault";

/** Round 4: each server profile keeps its media apart (the default profile keeps the old folders). */
const MEDIA_DIR = activeNames().mediaDir;
const MEDIA_TMP_DIR = activeNames().mediaTmpDir;

export type { RandomAccessFile } from "./random-access-file";
export { MemoryRandomAccessFile, extensionForMime } from "./random-access-file";

/** Creates the directory when missing and returns the real Expo Directory (no hand-written type cast). */
function ensureDir(dir: Directory): Directory {
  if (!dir.exists) dir.create();
  return dir;
}

class ExpoRandomAccessFile implements RandomAccessFile {
  constructor(
    private readonly file: File,
    readonly size: number,
  ) {}

  async read(offset: number, length: number): Promise<Uint8Array> {
    const handle = this.file.open();
    try {
      handle.offset = offset;
      return await handle.readBytes(length);
    } finally {
      handle.close();
    }
  }

  async write(offset: number, data: Uint8Array): Promise<void> {
    const handle = this.file.open();
    try {
      handle.offset = offset;
      await handle.writeBytes(data);
    } finally {
      handle.close();
    }
  }

  async close(): Promise<void> {}
}

function mediaDir(): Directory {
  return ensureDir(new Directory(Paths.document, MEDIA_DIR));
}

function mediaTmpDir(): Directory {
  return ensureDir(new Directory(Paths.cache, MEDIA_TMP_DIR));
}

export async function openExistingFile(uri: string): Promise<RandomAccessFile> {
  const file = new File(uri);
  if (!file.exists) {
    throw new Error("Media file is missing");
  }
  return new ExpoRandomAccessFile(file, file.size ?? 0);
}

/**
 * Creates a durable at-rest cipher file under Documents/gdot-media/{id}.genc.
 * Size is the cipher-slot capacity (plainSize + chunkCount * tag), not plaintext.
 */
export async function createOutputFile(
  attachmentId: string,
  _extension: string,
  size: number,
): Promise<{ file: RandomAccessFile; uri: string }> {
  mediaDir();
  const file = new File(
    Paths.document,
    MEDIA_DIR,
    `${attachmentId}.${MEDIA_AT_REST_EXT}`,
  );
  if (file.exists) {
    file.delete();
  }
  file.create();
  if (size > 0) {
    const handle = file.open();
    try {
      handle.offset = Math.max(0, size - 1);
      await handle.writeBytes(new Uint8Array([0]));
    } finally {
      handle.close();
    }
  }
  return { file: new ExpoRandomAccessFile(file, size), uri: file.uri };
}

/** Legacy helper: create a plaintext-sized file (tests / migration only). */
export async function createPlainOutputFile(
  attachmentId: string,
  extension: string,
  size: number,
): Promise<{ file: RandomAccessFile; uri: string }> {
  mediaDir();
  const file = new File(
    Paths.document,
    MEDIA_DIR,
    `${attachmentId}.${extension}`,
  );
  if (file.exists) file.delete();
  file.create();
  if (size > 0) {
    const handle = file.open();
    try {
      handle.offset = Math.max(0, size - 1);
      await handle.writeBytes(new Uint8Array([0]));
    } finally {
      handle.close();
    }
  }
  return { file: new ExpoRandomAccessFile(file, size), uri: file.uri };
}

export async function deleteLocalFile(uri: string): Promise<void> {
  try {
    const file = new File(uri);
    if (file.exists) file.delete();
  } catch {
    /* ignore */
  }
}

export async function wipeMediaPlaybackTemp(): Promise<number> {
  try {
    const dir = mediaTmpDir();
    const list = dir.list();
    let n = 0;
    for (const entry of list) {
      try {
        if (typeof entry === "string") {
          const f = new File(entry);
          if (f.exists) {
            f.delete();
            n++;
          }
        } else if (entry && typeof entry.delete === "function") {
          entry.delete();
          n++;
        } else if (entry && typeof entry.uri === "string") {
          const f = new File(entry.uri);
          if (f.exists) {
            f.delete();
            n++;
          }
        }
      } catch {
        /* ignore */
      }
    }
    return n;
  } catch {
    return 0;
  }
}

/** Native VaultFileAccess backed by expo-file-system. */
export function createNativeVaultFileAccess(): VaultFileAccess {
  return {
    async readFileBytes(uri: string): Promise<Uint8Array> {
      const file = new File(uri);
      if (!file.exists) throw new Error("missing file");
      const size = file.size ?? 0;
      const handle = file.open();
      try {
        handle.offset = 0;
        return await handle.readBytes(size);
      } finally {
        handle.close();
      }
    },
    async writeFileBytes(uri: string, bytes: Uint8Array): Promise<void> {
      const file = new File(uri);
      if (file.exists) file.delete();
      // Ensure parent dir
      if (uri.includes("gdot-media-tmp")) mediaTmpDir();
      else mediaDir();
      file.create();
      const handle = file.open();
      try {
        handle.offset = 0;
        await handle.writeBytes(bytes);
      } finally {
        handle.close();
      }
    },
    async deleteFile(uri: string): Promise<void> {
      await deleteLocalFile(uri);
    },
    async ensureDir(kind: "durable" | "tmp"): Promise<void> {
      if (kind === "tmp") mediaTmpDir();
      else mediaDir();
    },
    durableUri(attachmentId: string, ext = MEDIA_AT_REST_EXT): string {
      const file = new File(
        Paths.document,
        MEDIA_DIR,
        `${attachmentId}.${ext}`,
      );
      return file.uri;
    },
    tmpUri(attachmentId: string, ext: string): string {
      mediaTmpDir();
      const file = new File(
        Paths.cache,
        MEDIA_TMP_DIR,
        `${attachmentId}.${ext}`,
      );
      return file.uri;
    },
    async listDurableFiles(): Promise<string[]> {
      const dir = mediaDir();
      const list = dir.list();
      return list.map((e) => (typeof e === "string" ? e : e.uri));
    },
    async listTmpFiles(): Promise<string[]> {
      const dir = mediaTmpDir();
      const list = dir.list();
      return list.map((e) => (typeof e === "string" ? e : e.uri));
    },
    async wipeTmp(): Promise<number> {
      return wipeMediaPlaybackTemp();
    },
    async writeTmpNamedFile(attachmentId: string, fileName: string, bytes: Uint8Array): Promise<string> {
      mediaTmpDir();
      ensureDir(new Directory(Paths.cache, MEDIA_TMP_DIR, attachmentId));
      const file = new File(Paths.cache, MEDIA_TMP_DIR, attachmentId, fileName);
      if (file.exists) file.delete();
      file.create();
      const handle = file.open();
      try {
        handle.offset = 0;
        await handle.writeBytes(bytes);
      } finally {
        handle.close();
      }
      return file.uri;
    },
    async deleteTmpForAttachment(attachmentId: string): Promise<void> {
      const dir = new Directory(Paths.cache, MEDIA_TMP_DIR, attachmentId);
      if (dir.exists) dir.delete();
    },
  };
}

/** Deletes all files in the profile's media directory whose name starts with prefix. */
export async function deleteMediaFilesByPrefix(prefix: string): Promise<void> {
  try {
    const dir = mediaDir();
    if (!dir.exists) return;
    for (const entry of dir.list()) {
      if (entry instanceof File && entry.name.startsWith(prefix)) {
        try {
          entry.delete();
        } catch {
          // Best-effort cleanup.
        }
      }
    }
  } catch {
    // Best-effort cleanup.
  }
}
