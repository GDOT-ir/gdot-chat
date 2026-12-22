import { MemoryExpiryManifestStorage, type IExpiryManifestStorage } from "./expiry-reaper-manifest";

/** Web / Node test fallback storage (no native filesystem). */
export function createExpiryManifestStorage(_fileName: string): IExpiryManifestStorage {
  return new MemoryExpiryManifestStorage(null);
}
