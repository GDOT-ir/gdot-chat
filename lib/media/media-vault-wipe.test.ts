import { describe, expect, it } from "vitest";

import { createNativeVaultFileAccess } from "@/lib/media/chunk-file.web";
import { MediaPlaybackVault, type VaultFileAccess } from "@/lib/media/media-playback-vault";

function vaultWith(files: VaultFileAccess) {
  const native = { cleared: 0, unregistered: [] as string[] };
  const vault = new MediaPlaybackVault({
    files,
    native: {
      registerSession: () => undefined,
      unregisterSession: (id) => void native.unregistered.push(id),
      clearAll: () => void native.cleared++,
    },
  });
  return { vault, native };
}

describe("MediaPlaybackVault.wipeAll (SEC-04)", () => {
  it("deletes every durable file (.genc and plain), every temp, and native keys", async () => {
    const files = createNativeVaultFileAccess();
    const ids = Array.from({ length: 3 }, () => crypto.randomUUID());
    for (const id of ids) await files.writeFileBytes(files.durableUri(id), new Uint8Array([1]));
    await files.writeFileBytes(files.durableUri(ids[0]!, "jpg"), new Uint8Array([2]));
    await files.writeFileBytes(files.tmpUri(ids[1]!, "mp4"), new Uint8Array([3]));
    const { vault, native } = vaultWith(files);

    expect(await vault.wipeAll()).toBe(4);
    expect(await files.listDurableFiles()).toEqual([]);
    expect(await files.listTmpFiles()).toEqual([]);
    expect(native.cleared).toBe(1);
    expect(ids.some((id) => vault.isRegistered(id))).toBe(false);
  });

  it("is a no-op on an empty vault", async () => {
    const { vault } = vaultWith(createNativeVaultFileAccess());
    expect(await vault.wipeAll()).toBe(0);
  });

  it("throws when a file survives, so the caller can report it", async () => {
    const files = createNativeVaultFileAccess();
    const stubborn = files.durableUri(crypto.randomUUID());
    await files.writeFileBytes(stubborn, new Uint8Array([1]));
    const { vault } = vaultWith({ ...files, deleteFile: async () => Promise.reject(new Error("EPERM")) });
    await expect(vault.wipeAll()).rejects.toThrow(/1 file\(s\) remain/);
  });
});
