import type { LocalAttachment, LocalMessage } from "@/lib/db/types";

type AttachmentReader = {
  get: (id: string) => Promise<LocalAttachment | null>;
};

type PlaybackRegistrar = {
  registerForPlayback: (row: LocalAttachment) => Promise<boolean>;
};

/**
 * True when nothing about this row can change on its own any more: it is a durable at-rest `.genc`
 * file, fully transferred and already handed to the native streaming decryptor. Only then may the
 * in-memory copy stand in for the stored row. Every other state (uploading, downloading, pending,
 * failed, plaintext source still referenced, native session not ready) is re-read each time.
 */
export function isSettledAttachment(att: LocalAttachment): boolean {
  return (
    att.transferState === "available" &&
    att.atRestEncrypted === true &&
    att.nativePlaybackReady === true &&
    !!att.localUri &&
    att.localUri.endsWith(".genc")
  );
}

function sameStoredRecord(a: LocalAttachment, b: LocalAttachment): boolean {
  return (
    a.updatedAt === b.updatedAt &&
    a.transferState === b.transferState &&
    a.localUri === b.localUri &&
    a.sourceUri === b.sourceUri &&
    a.atRestEncrypted === b.atRestEncrypted &&
    a.durationMs === b.durationMs
  );
}

/**
 * Attachment rows for a page of messages, keyed by attachment id.
 *
 * An attachment changes after the chat screen first saw it: an outgoing recording is first
 * "uploading" with a plaintext file in the cache directory; once uploaded the plaintext file is
 * deleted and the row points at the encrypted `.genc` copy. Keeping the first copy forever would
 * leave the bubble on a plaintext player and a file that no longer exists. So every call re-reads
 * the rows that are not settled, and drops rows that no longer exist. Settled rows are kept as they
 * are, but their native playback session is re-registered (a no-op while it is still registered),
 * because leaving the chat clears all native sessions.
 *
 * When nothing changed, `base` itself is returned (same object), so a refresh that found nothing
 * new does not re-render the chat.
 */
export const ATTACHMENT_LOAD_CONCURRENCY = 5;

type AttachmentChange =
  | { kind: "unchanged" }
  | { kind: "delete" }
  | { kind: "set"; value: LocalAttachment; changed: boolean };

async function loadOne(
  id: string,
  cached: LocalAttachment | undefined,
  exists: boolean,
  attachmentStore: AttachmentReader,
  mediaVault?: PlaybackRegistrar,
): Promise<AttachmentChange> {
  if (cached && isSettledAttachment(cached)) {
    if (mediaVault) {
      let ok = false;
      try {
        ok = await mediaVault.registerForPlayback(cached);
      } catch {
        ok = false;
      }
      if (!ok) {
        return {
          kind: "set",
          value: { ...cached, nativePlaybackReady: false },
          changed: true,
        };
      }
    }
    return { kind: "unchanged" };
  }

  const att = await attachmentStore.get(id);
  if (!att) return exists ? { kind: "delete" } : { kind: "unchanged" };

  let fresh: LocalAttachment = att;
  if (
    mediaVault &&
    att.transferState === "available" &&
    (att.atRestEncrypted || (att.localUri && att.localUri.endsWith(".genc")))
  ) {
    try {
      const ok = await mediaVault.registerForPlayback(att);
      fresh = { ...att, atRestEncrypted: true, nativePlaybackReady: ok };
    } catch {
      /* native registration best-effort */
    }
  }

  // Keep the object identity when nothing changed so React does not re-render for nothing.
  const keep =
    cached &&
    sameStoredRecord(cached, fresh) &&
    cached.nativePlaybackReady === fresh.nativePlaybackReady;
  return keep
    ? { kind: "set", value: cached, changed: false }
    : { kind: "set", value: fresh, changed: true };
}

export async function loadAttachmentsFor(
  list: LocalMessage[],
  attachmentStore: AttachmentReader,
  base: Record<string, LocalAttachment> = {},
  mediaVault?: PlaybackRegistrar,
): Promise<Record<string, LocalAttachment>> {
  const next = { ...base };
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const m of list) {
    const id = m.attachmentId;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }

  const results: AttachmentChange[] = new Array(ids.length);
  let cursor = 0;
  let failure: { error: unknown } | null = null;
  const worker = async () => {
    while (!failure && cursor < ids.length) {
      const index = cursor++;
      const id = ids[index]!;
      try {
        results[index] = await loadOne(
          id,
          next[id],
          id in next,
          attachmentStore,
          mediaVault,
        );
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(ATTACHMENT_LOAD_CONCURRENCY, ids.length) },
      () => worker(),
    ),
  );
  if (failure) throw (failure as { error: unknown }).error;

  let changed = false;
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i]!;
    const result = results[i]!;
    if (result.kind === "delete") {
      delete next[id];
      changed = true;
    } else if (result.kind === "set") {
      next[id] = result.value;
      if (result.changed) changed = true;
    }
  }
  return changed ? next : base;
}
