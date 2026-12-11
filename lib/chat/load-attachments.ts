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
export async function loadAttachmentsFor(
  list: LocalMessage[],
  attachmentStore: AttachmentReader,
  base: Record<string, LocalAttachment> = {},
  mediaVault?: PlaybackRegistrar,
): Promise<Record<string, LocalAttachment>> {
  const next = { ...base };
  let changed = false;
  const seen = new Set<string>();
  for (const m of list) {
    const id = m.attachmentId;
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const cached = next[id];
    if (cached && isSettledAttachment(cached)) {
      if (mediaVault) {
        try {
          const ok = await mediaVault.registerForPlayback(cached);
          if (!ok) {
            next[id] = { ...cached, nativePlaybackReady: false };
            changed = true;
          }
        } catch {
          next[id] = { ...cached, nativePlaybackReady: false };
          changed = true;
        }
      }
      continue;
    }

    const att = await attachmentStore.get(id);
    if (!att) {
      if (id in next) {
        delete next[id];
        changed = true;
      }
      continue;
    }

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
    if (keep) {
      next[id] = cached;
    } else {
      next[id] = fresh;
      changed = true;
    }
  }
  return changed ? next : base;
}
