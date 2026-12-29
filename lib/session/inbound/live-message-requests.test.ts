import { describe, expect, it, vi } from "vitest";

import { bytesToText } from "@/lib/crypto/encoding";
import { randomUUID } from "@/lib/crypto/random-id";
import {
  serializeGroupControlPayload,
  serializeReceiptPayload,
  serializeTextPayload,
} from "@/lib/protocol/payload";
import { MESSAGE_REQUEST_TTL_MS } from "@/lib/session/inbound/constants";
import { PREDECRYPTED_QUARANTINE_MESSAGE_TYPE } from "@/lib/session/inbound/types";
import {
  CONTROL_PAYLOAD,
  createLiveRequestFixture,
  type RequestSenderKind,
} from "@/lib/test/live-message-requests-fixture";

const senders: RequestSenderKind[] = ["stranger", "accepted", "pending"];
const modes = [false, true];
const cases = senders.flatMap((sender) =>
  modes.map((sealed) => ({ sender, sealed, label: `${sender}, ${sealed ? "sealed" : "identified"}` })),
);

describe("Live inbound message requests", () => {
  it.each(cases)("notifies after storing a pending request and preserves consent ($label)", async ({ sender, sealed }) => {
    const f = await createLiveRequestFixture();
    const text = `Hello ${randomUUID()}`;
    const payload = serializeTextPayload(text);
    const env = f.envelope(sender, payload, { sealed });

    await f.processor.processEnvelope(env);

    const events = await f.events();
    expect(events).toHaveLength(1);
    expect(events[0]!.rows).toHaveLength(1);
    expect(events[0]!.rows[0]).toMatchObject({
      serverEnvelopeId: env.id,
      senderUserId: f.users[sender].id,
      senderUsername: f.users[sender].name,
      kind: "message_request",
      status: "pending",
    });
    if (sender !== "stranger" || sealed) {
      expect(events[0]!.rows[0]!.messageType).toBe(PREDECRYPTED_QUARANTINE_MESSAGE_TYPE);
      expect(bytesToText(events[0]!.rows[0]!.ciphertext)).toBe(payload);
    }
    expect(await f.conversationStore.listAll()).toEqual([]);
    expect(f.acked).toContain(env.id);

    await f.processor.processEnvelope(env);
    const pending = await f.processor.listMessageRequests();
    expect(pending).toHaveLength(1);
    expect(pending[0]!.id).toBe(events[0]!.rows[0]!.id);
    expect(await f.conversationStore.listAll()).toEqual([]);

    const conversation = await f.processor.acceptMessageRequest(pending[0]!.id);
    expect(conversation.peerUserId).toBe(f.users[sender].id);
    const messages = await f.messageStore.listByConversation(conversation.id, 100);
    expect(messages.map((m) => m.plaintext)).toEqual([text]);
    expect(await f.processor.listMessageRequests()).toEqual([]);
    expect(f.failures.filter((e) => e.errorClass === "unexpected")).toEqual([]);
  });

  it.each(cases)("does not notify or acknowledge when storing fails ($label)", async ({ sender, sealed }) => {
    const f = await createLiveRequestFixture();
    vi.spyOn(f.quarantineStore, "upsertPending").mockRejectedValueOnce(new Error("store unavailable"));
    const env = f.envelope(sender, undefined, { sealed });
    await f.processor.processEnvelope(env);
    expect(await f.events()).toEqual([]);
    expect(await f.processor.listMessageRequests()).toEqual([]);
    expect(f.acked).not.toContain(env.id);
  });

  it.each(cases)("drops messages from blocked senders without requesting ($label)", async ({ sender, sealed }) => {
    const f = await createLiveRequestFixture();
    await f.blockedSenderStore.block({ senderUserId: f.users[sender].id, blockedAtMs: Date.now() });
    const env = f.envelope(sender, undefined, { sealed });
    await f.processor.processEnvelope(env);
    expect(f.acked).toContain(env.id);
    expect(await f.processor.listMessageRequests()).toEqual([]);
    expect(await f.conversationStore.listAll()).toEqual([]);
    expect(await f.events()).toEqual([]);
  });

  it.each(
    (["accepted", "pending"] as const).flatMap((sender) =>
      modes.map((sealed) => ({ sender, sealed, label: `${sender}, ${sealed ? "sealed" : "identified"}` })),
    ),
  )("consumes group control traffic and receipts silently ($label)", async ({ sender, sealed }) => {
    const f = await createLiveRequestFixture();
    const groupId = f.groups![sender].id;
    const envelopes = [
      f.envelope(sender, CONTROL_PAYLOAD, { sealed }),
      f.envelope(sender, CONTROL_PAYLOAD, { sealed, groupId }),
      f.envelope(
        sender,
        serializeGroupControlPayload({
          event: "renamed",
          actorUserId: f.users[sender].id,
          name: `Renamed ${randomUUID().slice(0, 8)}`,
        }),
        { sealed, groupId },
      ),
      f.envelope(sender, serializeReceiptPayload([randomUUID()]), { sealed }),
      f.envelope(sender, serializeReceiptPayload([randomUUID()], { kind: "read", groupId }), { sealed }),
      f.envelope(
        sender,
        serializeReceiptPayload([randomUUID()], { groupId: randomUUID() }),
        { sealed },
      ),
    ];
    for (const env of envelopes) await f.processor.processEnvelope(env);

    expect(f.ingested).toHaveLength(2);
    for (const env of envelopes) expect(f.acked).toContain(env.id);
    expect(await f.processor.listMessageRequests()).toEqual([]);
    expect(await f.events()).toEqual([]);
    expect(
      (await f.conversationStore.listAll()).filter((c) =>
        Object.values(f.users).some((u) => u.id === c.peerUserId),
      ),
    ).toEqual([]);
    expect(f.failures.filter((e) => e.errorClass === "unexpected")).toEqual([]);
  });

  it("notifies only when expiring removes stale requests", async () => {
    const f = await createLiveRequestFixture();
    await f.processor.expireStaleMessageRequests();
    expect(await f.events()).toHaveLength(0);

    const old = f.envelope("accepted");
    await f.processor.processEnvelope(old);
    await f.processor.expireStaleMessageRequests();
    expect(await f.events()).toHaveLength(1);
    expect(await f.processor.listMessageRequests()).toHaveLength(1);

    f.advance(1000);
    const newer = f.envelope("stranger");
    await f.processor.processEnvelope(newer);
    const before = (await f.events()).length;

    f.advance(MESSAGE_REQUEST_TTL_MS - 999);
    await f.processor.expireStaleMessageRequests();
    const afterFirst = await f.events();
    expect(afterFirst).toHaveLength(before + 1);
    expect(afterFirst.at(-1)!.rows.map((r) => r.serverEnvelopeId)).toEqual([newer.id]);
    expect(await f.quarantineStore.getByServerEnvelopeId(old.id)).toMatchObject({
      status: "expired",
    });

    await f.processor.expireStaleMessageRequests();
    expect(await f.events()).toHaveLength(before + 1);

    f.advance(1000);
    await f.processor.expireStaleMessageRequests();
    const afterSecond = await f.events();
    expect(afterSecond).toHaveLength(before + 2);
    expect(afterSecond.at(-1)!.rows).toEqual([]);

    await f.processor.expireStaleMessageRequests();
    expect(await f.events()).toHaveLength(before + 2);
  });
});
