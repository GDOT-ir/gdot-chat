/**
 * GC-15: the attachment button's flow, shared by ChatRoom and GroupRoom (1:1 / group parity):
 *
 *   menu → Gallery | Camera | File (each OS screen inside the app-lock exemption)
 *        → prepare (photo re-encoded, preview made; file dry-run cleaned)
 *        → warning first when a file's metadata cannot be removed
 *        → send through SyncService (encrypt + chunked upload + Signal descriptor).
 */
import { useCallback, useEffect, useRef, useLayoutEffect, useState } from "react";
import { Alert } from "react-native";

import {
  pickFile,
  pickFromCamera,
  pickFromGallery,
  type PickOutcome,
  type PickerModules,
} from "@/lib/media/attachment-pickers";
import { nativeImageProcessor, type ImageProcessor } from "@/lib/media/image-processor";
import { prepareAttachment, type PrepareDeps } from "@/lib/media/prepare-attachment";
import { deleteLocalFile } from "@/lib/media/chunk-file";
import type { AttachmentSource } from "@/components/composer/attachment-menu";
import { UNCLEANABLE_FILE_TEXT } from "@/lib/media/sanitize";
import { useAppServices } from "@/lib/services/app-services-context";
import type { OutgoingMediaInput } from "@/lib/session/sync-service";

export const UNCLEANABLE_FILE_TITLE = "Send without removing hidden info?";

/** Asks the user whether to send a file whose metadata cannot be removed. */
export type ConfirmUncleanable = (fileName: string) => Promise<boolean>;

export const confirmUncleanableWithAlert: ConfirmUncleanable = (fileName) =>
  new Promise((resolve) => {
    Alert.alert(
      UNCLEANABLE_FILE_TITLE,
      `“${fileName}”: ${UNCLEANABLE_FILE_TEXT}`,
      [
        { text: "Cancel", style: "cancel", onPress: () => resolve(false) },
        { text: "Send anyway", style: "destructive", onPress: () => resolve(true) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });

export type UseAttachmentSenderOptions = {
  /** 1:1 conversation id, or the group id for a group. */
  conversationId: string;
  groupId?: string;
  /** Sending is blocked (identity change, app gate…): the message is shown instead. */
  blockedMessage?: string | null;
  onError: (message: string) => void;
  /** Called when a send started (the bubble exists) and again when it finished. */
  onProgress?: () => void;
  /** Test seams. */
  pickers?: Partial<Record<AttachmentSource, (mods?: PickerModules) => Promise<PickOutcome>>>;
  images?: ImageProcessor;
  prepareDeps?: Partial<PrepareDeps>;
  confirmUncleanable?: ConfirmUncleanable;
};

const DEFAULT_PICKERS: Record<AttachmentSource, () => Promise<PickOutcome>> = {
  gallery: () => pickFromGallery(),
  camera: () => pickFromCamera(),
  file: () => pickFile(),
};

export function useAttachmentSender(opts: UseAttachmentSenderOptions) {
  const { syncService } = useAppServices();
  const [menuVisible, setMenuVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const optsRef = useRef(opts);
  useLayoutEffect(() => {
    optsRef.current = opts;
  });
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const openMenu = useCallback(() => {
    const blocked = optsRef.current.blockedMessage;
    if (blocked) {
      optsRef.current.onError(blocked);
      return;
    }
    setMenuVisible(true);
  }, []);
  const closeMenu = useCallback(() => setMenuVisible(false), []);

  const send = useCallback(
    async (input: OutgoingMediaInput) => {
      const o = optsRef.current;
      const run = o.groupId
        ? syncService.sendGroupOutgoingMedia(o.groupId, input)
        : syncService.sendOutgoingMedia(o.conversationId, input);
      // Show the "uploading" bubble while the upload runs.
      const early = setTimeout(() => optsRef.current.onProgress?.(), 250);
      try {
        await run;
      } finally {
        clearTimeout(early);
        optsRef.current.onProgress?.();
      }
    },
    [syncService],
  );

  const choose = useCallback(
    async (source: AttachmentSource) => {
      setMenuVisible(false);
      const o = optsRef.current;
      if (o.blockedMessage) {
        o.onError(o.blockedMessage);
        return;
      }
      setBusy(true);
      try {
        const pick = o.pickers?.[source] ?? DEFAULT_PICKERS[source];
        const outcome = await pick();
        if (outcome.status === "cancelled") return;
        if (outcome.status === "denied") {
          o.onError(outcome.message);
          return;
        }
        const prepared = await prepareAttachment(outcome.item, {
          images: o.images ?? nativeImageProcessor,
          ...o.prepareDeps,
        });
        if (prepared.status === "rejected") {
          o.onError(prepared.message);
          return;
        }
        let input = prepared.input;
        if (prepared.status === "needs_confirmation") {
          const confirm = o.confirmUncleanable ?? confirmUncleanableWithAlert;
          const ok = await confirm(input.fileName ?? "This file");
          if (!ok) {
            await (o.prepareDeps?.deleteFile ?? deleteLocalFile)(input.uri).catch(() => undefined);
            return;
          }
          input = { ...input, allowUnchecked: true };
        }
        // The chat may have become blocked while the picker was open.
        if (optsRef.current.blockedMessage) {
          await (o.prepareDeps?.deleteFile ?? deleteLocalFile)(input.uri).catch(() => undefined);
          optsRef.current.onError(optsRef.current.blockedMessage);
          return;
        }
        // The upload shows in its bubble; the button is free for the next attachment.
        if (mounted.current) setBusy(false);
        await send(input);
      } catch (e) {
        optsRef.current.onError(e instanceof Error ? e.message : "Could not send the attachment.");
      } finally {
        if (mounted.current) setBusy(false);
      }
    },
    [send],
  );

  return { menuVisible, openMenu, closeMenu, choose, busy };
}
