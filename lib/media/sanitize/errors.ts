/**
 * Phase 2 round 7 (D9 = fail closed): any problem while removing metadata stops the send.
 * The message is what the chat screens show (1:1 and group alike).
 */
export const METADATA_STRIP_FAILED_TEXT = "Could not remove location and device info — not sent.";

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
