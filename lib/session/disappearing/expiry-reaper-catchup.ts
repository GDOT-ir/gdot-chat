/**
 * Coordinates expired-media cleanup catch-up after device/app unlock.
 *
 * On iOS with NSFileProtectionComplete, background wake while the device is locked
 * cannot read Documents/ or delete locked media files. Calling this on unlock runs
 * the native expiry reaper first, reloads the manifest so JS sees what was deleted,
 * and tolerates any transient/locked errors without throwing.
 */

export interface ExpiryReaperCatchUpDeps {
  runNativeReaper?: () => Promise<unknown> | undefined;
  reloadManifest: () => Promise<unknown>;
}

export async function catchUpExpiryReaperOnUnlock(
  deps: ExpiryReaperCatchUpDeps,
): Promise<{ nativeReaped: boolean; manifestReloaded: boolean }> {
  let nativeReaped = false;
  let manifestReloaded = false;
  if (deps.runNativeReaper) {
    try {
      await deps.runNativeReaper();
      nativeReaped = true;
    } catch {
      // Never block unlock if native reaper fails or device is still transitioning.
    }
  }
  try {
    await deps.reloadManifest();
    manifestReloaded = true;
  } catch {
    // Manifest will reload on next sweep / unlock.
  }
  return { nativeReaped, manifestReloaded };
}
