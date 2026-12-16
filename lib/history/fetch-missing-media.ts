/**
 * Phase 3 round 1b follow-up — media the old phone never downloaded, fetched before it is copied.
 *
 * Uses this phone's normal download path (MediaTransferService.downloadAttachment: its own access
 * to the relay, every chunk authenticated with the attachment's key, stored at rest encrypted), so
 * the exporter then copies the at-rest cipher chunks exactly like media that was downloaded before.
 *   - "available": the file is on this phone now;
 *   - "gone": the server copy no longer exists (expired / deleted, HTTP 404) → the new phone shows
 *     "no longer available";
 *   - "failed": network error, timeout or anything else → the transfer goes on and only the
 *     descriptor (and preview) is copied, as before.
 */
import type { IAttachmentStore } from "@/lib/db/attachment-store";
import type { LocalAttachment } from "@/lib/db/types";

import type { MissingMediaResult } from "./history-exporter";

export const MISSING_MEDIA_TIMEOUT_MS = 60_000;

export type FetchMissingMediaDeps = {
  downloadAttachment: (attachmentId: string) => Promise<void>;
  attachmentStore: Pick<IAttachmentStore, "get">;
  getStatus?: (attachmentId: string) => Promise<unknown>;
  timeoutMs?: number;
};

function isGone(e: unknown): boolean {
  const err = e as { status?: number; message?: string } | null;
  return !!err && (err.status === 404 || /no longer available/i.test(err.message ?? ""));
}

function isNotFound(e: unknown): boolean {
  return (e as { status?: number } | null)?.status === 404;
}

export function createMissingMediaFetcher(d: FetchMissingMediaDeps): (att: LocalAttachment) => Promise<MissingMediaResult> {
  const timeoutMs = d.timeoutMs ?? MISSING_MEDIA_TIMEOUT_MS;
  return async (att) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        d.downloadAttachment(att.attachmentId),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("history: media download timed out")), timeoutMs);
        }),
      ]);
    } catch (e) {
      if (isGone(e)) return "gone";
      // Some failures hide the status: ask the relay once whether the copy still exists.
      if (d.getStatus) {
        try {
          await d.getStatus(att.attachmentId);
        } catch (s) {
          if (isNotFound(s)) return "gone";
        }
      }
      return "failed";
    } finally {
      if (timer) clearTimeout(timer);
    }
    const row = await d.attachmentStore.get(att.attachmentId);
    return row?.transferState === "available" && row.localUri && row.atRestEncrypted ? "available" : "failed";
  };
}
