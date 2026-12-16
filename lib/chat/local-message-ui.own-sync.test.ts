/**
 * Phase 3 round 1 — media WE sent from another own device arrives like received media: until its
 * download is done the bubble must not try to play a missing / partial file. Media sent from this
 * device (uploading / ready, with its own source file) keeps playing as before.
 */
import { randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";

import { localMessageToUi } from "@/lib/chat/local-message-ui";
import type { LocalAttachment, LocalMessage } from "@/lib/db/types";

function pair(state: LocalAttachment["transferState"], localUri?: string, extra: Partial<LocalAttachment> = {}) {
  const attachmentId = randomUUID();
  const m: LocalMessage = {
    id: randomUUID(),
    clientId: randomUUID(),
    conversationId: randomUUID(),
    direction: "outgoing",
    kind: "image",
    plaintext: "",
    status: "sent",
    senderDeviceId: randomUUID(),
    createdAt: Date.now(),
    attachmentId,
  };
  const a = {
    attachmentId,
    messageId: m.id,
    kind: "image",
    mimeType: "image/jpeg",
    plainSizeBytes: 10,
    chunkSize: 10,
    chunkCount: 1,
    mediaKey: new Uint8Array(32),
    noncePrefix: new Uint8Array(8),
    transferState: state,
    localUri,
    ...extra,
  } as LocalAttachment;
  return { m, a };
}

describe("localMessageToUi — synced own media", () => {
  it("hides the file while a synced own copy is pending / downloading / failed mid-way", () => {
    for (const [state, uri] of [
      ["pending", undefined],
      ["downloading", "file:///x/part.genc"],
      ["failed", "file:///x/part.genc"],
      ["failed", undefined],
    ] as const) {
      const { m, a } = pair(state, uri);
      const ui = localMessageToUi(m, "Peer", [], a);
      expect(ui.isMine).toBe(true);
      expect(ui.mediaUri).toBeUndefined();
      expect(ui.encryptedPlayback).toBe(false);
      expect(ui.transferState).toBe(state);
    }
  });

  it("shows it once downloaded (encrypted at rest)", () => {
    const { m, a } = pair("available", "file:///x/done.genc", { atRestEncrypted: true });
    const ui = localMessageToUi(m, "Peer", [], a);
    expect(ui.encryptedPlayback).toBe(true);
  });

  it("media sent from this device still shows while uploading or after a failed upload", () => {
    const up = pair("uploading", "file:///photos/" + randomUUID() + ".jpg");
    expect(localMessageToUi(up.m, "Peer", [], up.a).mediaUri).toBe(up.a.localUri);
    const failed = pair("failed", "file:///photos/" + randomUUID() + ".jpg");
    expect(localMessageToUi(failed.m, "Peer", [], failed.a).mediaUri).toBe(failed.a.localUri);
  });
});
