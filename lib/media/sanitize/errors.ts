import { t } from "@/lib/i18n";
/**
 * Phase 2 round 7 (D9 = fail closed): any problem while removing metadata stops the send.
 * The message is what the chat screens show (1:1 and group alike).
 */
export const METADATA_STRIP_FAILED_TEXT = t("media.stripFailed");

export class MetadataStripError extends Error {
  /** Developer detail (never shown to the user, never contains file bytes). */
  readonly reason: string;
  constructor(reason: string) {
    super(METADATA_STRIP_FAILED_TEXT);
    this.name = "MetadataStripError";
    this.reason = reason;
  }
}

export function fail(reason: string): never {
  throw new MetadataStripError(reason);
}
