import {
  createOutputFile,
  deleteLocalFile,
  openExistingFile,
} from "@/lib/media/chunk-file";
import { MEDIA_AT_REST_EXT } from "@/lib/media/media-at-rest";
import type { ProfilePhotoFileStore } from "@/lib/profile/profile-photo-service";

const MAX_READ_BYTES = 512 * 1024;

/**
 * Stores ONLY encrypted profile-photo ciphertext blobs (`.genc`) using the app's
 * standard media file layer. Decrypted bytes are never written to durable storage;
 * profile keys stay inside SQLCipher.
 */
export class DiskProfilePhotoFileStore implements ProfilePhotoFileStore {
  private readonly trackedPaths = new Set<string>();

  async writeCiphertext(blobId: string, bytes: Uint8Array): Promise<string> {
    const { file, uri } = await createOutputFile(`profile-${blobId}`, MEDIA_AT_REST_EXT, bytes.length);
    try {
      await file.write(0, bytes);
      this.trackedPaths.add(uri);
      return uri;
    } finally {
      await file.close().catch(() => undefined);
    }
  }

  async readCiphertext(path: string): Promise<Uint8Array | null> {
    try {
      const file = await openExistingFile(path);
      try {
        if (file.size <= 0 || file.size > MAX_READ_BYTES) return null;
        return await file.read(0, file.size);
      } finally {
        await file.close().catch(() => undefined);
      }
    } catch {
      return null;
    }
  }

  async deleteCiphertext(path: string): Promise<void> {
    this.trackedPaths.delete(path);
    await deleteLocalFile(path).catch(() => undefined);
  }

  async wipeAll(): Promise<void> {
    const paths = Array.from(this.trackedPaths);
    this.trackedPaths.clear();
    await Promise.all(paths.map((p) => deleteLocalFile(p).catch(() => undefined)));
  }
}

export class MemoryProfilePhotoFileStore implements ProfilePhotoFileStore {
  readonly blobs = new Map<string, Uint8Array>();

  async writeCiphertext(blobId: string, bytes: Uint8Array): Promise<string> {
    const path = `mem://profile-${blobId}.${MEDIA_AT_REST_EXT}`;
    this.blobs.set(path, new Uint8Array(bytes));
    return path;
  }

  async readCiphertext(path: string): Promise<Uint8Array | null> {
    const b = this.blobs.get(path);
    return b ? new Uint8Array(b) : null;
  }

  async deleteCiphertext(path: string): Promise<void> {
    this.blobs.delete(path);
  }

  async wipeAll(): Promise<void> {
    this.blobs.clear();
  }
}
