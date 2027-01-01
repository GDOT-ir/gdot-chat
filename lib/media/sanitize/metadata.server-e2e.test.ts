/**
 * Phase 2 round 7 end to end over the real relay — metadata stripping, 1:1 and group with the
 * same steps. The sender records voice and video notes full of location / device / date
 * metadata (and a timed location track and an appended trailer); every receiving device
 * downloads and decrypts them and finds none of it, with the audio/video data intact. The
 * server only ever saw the recipient (or group) and the size. A file whose metadata cannot be
 * removed is refused before anything is stored or uploaded. Fresh accounts and groups per test.
 */
import { describe, expect, it } from "vitest";

import { ensureConversation } from "@/lib/auth/start-conversation";
import { decryptFixedSlotCipherToPlaintext } from "@/lib/media/media-at-rest";
import { MemoryRandomAccessFile } from "@/lib/media/random-access-file";
import { auditMp4 } from "@/lib/media/sanitize/audit-mp4";
import { METADATA_STRIP_FAILED_TEXT, MetadataStripError, sanitizeMedia } from "@/lib/media/sanitize";
import { containsPrivateMarkers, dirtyRecording, patternBytes } from "@/lib/test/media-fixtures";
import { createClientStack, pumpAll, type ClientStack } from "@/lib/test/server-e2e/client-stack";

const T = 240_000;
const unique = (who: string) => `${who}-${crypto.randomUUID()}`;
const seed = () => 1 + Math.floor(Math.random() * 10_000);

type Setup = {
  sender: ClientStack;
  receivers: ClientStack[];
  all: ClientStack[];
  idOf: (s: ClientStack) => string;
  send: (uri: string, kind: "voice" | "video", mimeType: string) => Promise<void>;
  expectedCreateKeys: string[];
};

async function setupDirect(): Promise<Setup> {
  const alice = await createClientStack(unique("md-a"), { media: true });
  const bob = await createClientStack(unique("md-b"), { media: true });
  const bobTablet = await createClientStack(unique("md-bt"), { linkFrom: bob, media: true });
  const ids = new Map<ClientStack, string>();
  ids.set(alice, (await ensureConversation({ conversationStore: alice.conversationStore, peerUserId: bob.userId, peerUsername: bob.username, peerDeviceId: bob.deviceId })).id);
  for (const r of [bob, bobTablet]) {
    ids.set(r, (await ensureConversation({ conversationStore: r.conversationStore, peerUserId: alice.userId, peerUsername: alice.username, peerDeviceId: alice.deviceId })).id);
  }
  return {
    sender: alice,
    receivers: [bob, bobTablet],
    all: [alice, bob, bobTablet],
    idOf: (s) => ids.get(s)!,
    send: (uri, kind, mimeType) => alice.syncService.sendOutgoingMedia(ids.get(alice)!, { uri, kind, mimeType, durationMs: 1000 }),
    expectedCreateKeys: ["recipientUserId", "sizeBytes"],
  };
}

async function setupGroup(): Promise<Setup> {
  const alice = await createClientStack(unique("mg-a"), { media: true });
  const bob = await createClientStack(unique("mg-b"), { media: true });
  const carol = await createClientStack(unique("mg-c"), { media: true });
  const g = await alice.groupsApi.create({ memberUserIds: [bob.userId, carol.userId] });
  await alice.groupSyncService.syncGroup(g.id, g);
  for (const m of [bob, carol]) await m.syncService.syncGroups();
  await pumpAll([alice, bob, carol]);
  return {
    sender: alice,
    receivers: [bob, carol],
    all: [alice, bob, carol],
    idOf: () => g.id,
    send: (uri, kind, mimeType) => alice.syncService.sendGroupOutgoingMedia(g.id, { uri, kind, mimeType, durationMs: 1000 }),
    expectedCreateKeys: ["groupId", "sizeBytes"],
  };
}

/** Records what the sender's client asks the server to create (the only attachment metadata it sends). */
function spyCreates(s: ClientStack): Record<string, unknown>[] {
  const bodies: Record<string, unknown>[] = [];
  // create(body, downloadTokenHash): the hash travels as the X-Gdot-Download-Token-Hash header,
  // so the spy must pass it on unchanged (the server rejects a create without a valid hash).
  type CreateFn = (b: Record<string, unknown>, downloadTokenHash: string) => Promise<unknown>;
  const api = s.attachmentsApi as unknown as { create: CreateFn };
  const orig: CreateFn = api.create.bind(api);
  api.create = async (b, downloadTokenHash) => {
    bodies.push({ ...b });
    return orig(b, downloadTokenHash);
  };
  return bodies;
}

const mediaRows = (s: ClientStack, conversationId: string) =>
  [...s.messageStore.messages.values()].filter((m) => m.conversationId === conversationId && (m.kind === "voice" || m.kind === "video"));

/** Downloads (if the automatic download has not finished) and decrypts what this device received. */
async function receivedBytes(s: ClientStack, attachmentId: string): Promise<Uint8Array> {
  for (let i = 0; i < 50; i++) {
    const row = await s.stores.attachmentStore.get(attachmentId);
    if (row?.transferState === "available" && s.mediaDownloads.has(attachmentId)) break;
    if (row && row.transferState !== "downloading") {
      await s.mediaTransfer!.downloadAttachment(attachmentId).catch(() => undefined);
    } else {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  const row = (await s.stores.attachmentStore.get(attachmentId))!;
  expect(row.transferState).toBe("available");
  return decryptFixedSlotCipherToPlaintext({
    key: row.mediaKey,
    noncePrefix: row.noncePrefix,
    attachmentId,
    plainSize: row.plainSizeBytes,
    chunkSize: row.chunkSize,
    chunkCount: row.chunkCount,
    fileBytes: s.mediaDownloads.get(attachmentId)!.bytes(),
  });
}

async function expectedClean(dirty: Uint8Array, mime: string): Promise<Uint8Array> {
  const view = await sanitizeMedia(new MemoryRandomAccessFile(new Uint8Array(dirty)), mime);
  return view.read(0, view.size);
}

describe.each([
  { name: "1:1 (contact has two devices)", setup: setupDirect },
  { name: "group (sender + two members)", setup: setupGroup },
])("server-e2e: media metadata stripping — $name", ({ setup }) => {
  it(
    "voice and video notes full of location and device info arrive without it on every device",
    async () => {
      const x = await setup();
      const creates = spyCreates(x.sender);
      const voice = dirtyRecording({ kind: "voice", seed: seed() });
      const video = dirtyRecording({ kind: "video", moovFirst: true, seed: seed() });
      expect(containsPrivateMarkers(voice).length).toBeGreaterThan(3);
      const vUri = `mem://rec-${crypto.randomUUID()}`;
      const cUri = `mem://rec-${crypto.randomUUID()}`;
      x.sender.mediaFiles.set(vUri, voice);
      x.sender.mediaFiles.set(cUri, video);
      await x.send(vUri, "voice", "audio/mp4");
      await x.send(cUri, "video", "video/mp4");
      await pumpAll(x.all);

      const want = { voice: await expectedClean(voice, "audio/mp4"), video: await expectedClean(video, "video/mp4") };
      for (const r of x.receivers) {
        const got = mediaRows(r, x.idOf(r));
        expect(got.map((m) => m.kind).sort()).toEqual(["video", "voice"]);
        for (const m of got) {
          const bytes = await receivedBytes(r, m.attachmentId!);
          expect(containsPrivateMarkers(bytes)).toEqual([]);
          expect(await auditMp4(new MemoryRandomAccessFile(bytes))).toEqual([]);
          expect(Buffer.from(bytes).equals(Buffer.from(want[m.kind as "voice" | "video"]))).toBe(true);
        }
      }
      // The server was told who it is for and how big it is — no name, no capture time, no type.
      expect(creates).toHaveLength(2);
      for (const b of creates) expect(Object.keys(b).sort()).toEqual(x.expectedCreateKeys.sort());
      expect(creates.map((b) => b.sizeBytes).sort()).toEqual([want.voice.length, want.video.length].sort());
    },
    T,
  );

  it(
    "a file whose metadata cannot be removed is refused: nothing stored, uploaded or delivered",
    async () => {
      const x = await setup();
      const creates = spyCreates(x.sender);
      const uri = `mem://rec-${crypto.randomUUID()}`;
      x.sender.mediaFiles.set(uri, patternBytes(3_000, seed()));
      const err = await x.send(uri, "voice", "audio/mp4").catch((e: unknown) => e);
      expect(err).toBeInstanceOf(MetadataStripError);
      expect((err as Error).message).toBe(METADATA_STRIP_FAILED_TEXT);
      await pumpAll(x.all);
      expect(creates).toHaveLength(0);
      expect(mediaRows(x.sender, x.idOf(x.sender))).toHaveLength(0);
      for (const r of x.receivers) expect(mediaRows(r, x.idOf(r))).toHaveLength(0);
    },
    T,
  );
});
