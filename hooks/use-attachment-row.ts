/**
 * GC-15: image / file bubbles read their own attachment row (progress, state, thumbnail) and
 * re-read it while a transfer runs, so the bubble stays current even if the message list's
 * cached copy is stale. Cleared while the app is locked.
 */
import { useEffect, useState } from "react";

import type { LocalAttachment } from "@/lib/db/types";
import { useAppLock } from "@/lib/providers/app-lock-provider";
import { useAppServices } from "@/lib/services/app-services-context";

export const ATTACHMENT_ROW_POLL_MS = 700;

const FINAL_STATES = new Set(["available", "failed", "download_failed", "expired", "pending"]);

export function isTransferring(row: Pick<LocalAttachment, "transferState"> | null | undefined): boolean {
  return row?.transferState === "uploading" || row?.transferState === "downloading";
}

/** 0..1 for an upload / download in progress. */
export function transferProgress(row: LocalAttachment | null | undefined): number {
  if (!row || row.chunkCount <= 0) return 0;
  const done =
    row.transferState === "uploading"
      ? row.uploadedChunks.length
      : row.transferState === "downloading"
        ? row.downloadedChunks.length
        : row.chunkCount;
  return Math.min(1, done / row.chunkCount);
}

export function useAttachmentRow(
  attachmentId: string | undefined,
  /** The list's last-known state: a change restarts the polling. */
  stateHint?: string,
): LocalAttachment | null {
  const { attachmentStore } = useAppServices();
  const { dbReady } = useAppLock();
  const [row, setRow] = useState<LocalAttachment | null>(null);

  useEffect(() => {
    if (!attachmentId || !dbReady) {
      setRow(null);
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const load = async () => {
      try {
        const next = await attachmentStore.get(attachmentId);
        if (cancelled) return;
        setRow(next);
        if (!next || !FINAL_STATES.has(next.transferState)) {
          timer = setTimeout(() => void load(), ATTACHMENT_ROW_POLL_MS);
        }
      } catch {
        if (!cancelled) timer = setTimeout(() => void load(), ATTACHMENT_ROW_POLL_MS * 3);
      }
    };
    void load();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [attachmentId, attachmentStore, dbReady, stateHint]);

  return row;
}
