/**
 * Phase 3 round 3 — where a finished backup file may go.
 *
 * Only two ways out: the system share sheet ("share", the user picks an app or Files) or keeping
 * it inside this app ("local_save", to share later). There is no direct "Save to Files" / cloud
 * upload of our own. BackupDestinationPolicy is the hook a later round (managed devices, Round 5)
 * uses to allow fewer destinations; the default allows both.
 */
export type BackupDestinationKind = "share" | "local_save";

export type DestinationCheck = { ok: true } | { ok: false; reason: string };

export interface BackupDestinationPolicy {
  allowedDestinations(): BackupDestinationKind[];
  check(kind: BackupDestinationKind): DestinationCheck;
}

export const ALL_DESTINATIONS: readonly BackupDestinationKind[] = ["share", "local_save"];

export function makeDestinationPolicy(allowed: readonly BackupDestinationKind[] = ALL_DESTINATIONS, reason = "Your organisation does not allow this."): BackupDestinationPolicy {
  const set = new Set(allowed.filter((k) => ALL_DESTINATIONS.includes(k)));
  return {
    allowedDestinations: () => ALL_DESTINATIONS.filter((k) => set.has(k)),
    check: (kind) => (set.has(kind) ? { ok: true } : { ok: false, reason }),
  };
}

export const defaultDestinationPolicy: BackupDestinationPolicy = makeDestinationPolicy();
export const INTRANET_LOCAL_BACKUP_ONLY_TOGGLE_ID = "intranet-local-backup-only";
export const INTRANET_LOCAL_ONLY_REASON = "Local-only backup mode is enabled. Turn off 'Keep backups on this phone only' in Settings → Advanced to share backups to other apps.";

/**
 * Dynamic backup destination policy backed by a live local-only/Intranet toggle.
 * When local-only mode is active, backups are restricted strictly to local device storage
 * so users cannot accidentally send encrypted backups to cloud apps via the share sheet.
 */
export function makeDynamicDestinationPolicy(
  isLocalOnly: () => boolean,
  reason: string = INTRANET_LOCAL_ONLY_REASON,
): BackupDestinationPolicy {
  return {
    allowedDestinations: () => (isLocalOnly() ? ["local_save"] : [...ALL_DESTINATIONS]),
    check: (kind) => {
      if (kind === "share" && isLocalOnly()) return { ok: false, reason };
      return ALL_DESTINATIONS.includes(kind) ? { ok: true } : { ok: false, reason };
    },
  };
}

export type BackupDestinationIo = {
  /** Opens the system share sheet for the file; resolves when the sheet closes. */
  share(uri: string, name: string): Promise<void>;
  /** Moves the file into this app's own backup folder; returns its new uri. */
  saveLocal(uri: string, name: string): Promise<string>;
  deleteFile(uri: string): Promise<void>;
};

/**
 * Hand the finished file to the chosen destination. A policy refusal deletes the file.
 */
export async function deliverBackup(
  kind: BackupDestinationKind,
  file: { uri: string; name: string },
  io: BackupDestinationIo,
  policy: BackupDestinationPolicy = defaultDestinationPolicy,
): Promise<{ kind: BackupDestinationKind; uri: string | null }> {
  const c = policy.check(kind);
  if (!c.ok) {
    await io.deleteFile(file.uri).catch(() => undefined);
    throw new Error(c.reason);
  }
  if (kind === "local_save") return { kind, uri: await io.saveLocal(file.uri, file.name) };
  // The temporary copy is NOT deleted here: on Android the receiving app may still be reading it
  // when the sheet returns. The backup screen deletes it when it closes, and every app start wipes
  // the temporary folder.
  await io.share(file.uri, file.name);
  return { kind, uri: file.uri };
}
