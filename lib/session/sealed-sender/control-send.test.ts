import { describe, expect, it, vi } from "vitest";

import { MigrationRunner } from "@/lib/db/migration-runner";
import type { SealedSenderService } from "@/lib/session/sealed-sender-service";
import { SqliteCliDatabase } from "@/lib/test/sqlite-cli-database";
import {
  CONTROL_OUTBOX_MAX_ATTEMPTS,
  CONTROL_OUTBOX_TTL_MS,
  MemorySealedControlOutboxStore,
  SealedControlSender,
  SqlSealedControlOutboxStore,
} from "./control-send";

function makeDeferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeSealedMock(
  impl: (args: {
    recipientUserId: string;
    recipientDeviceId: string;
    messageType: number;
    ciphertextBase64: string;
  }) => Promise<{ envelopeId: string }>,
): SealedSenderService {
  return {
    isConfigured: () => true,
    sendSealedMessageOrThrow: vi.fn(impl),
  } as unknown as SealedSenderService;
}

describe("PERF-46 sealed_control_outbox bounds, purge, and flush coalescing", () => {
  it("prunes TTL-expired rows, exhausted rows, and trims oldest rows beyond maxRows", async () => {
    const now = 1_700_000_000_000;
    const store = new MemorySealedControlOutboxStore();
    await store.enqueue({
      id: "expired",
      kind: "contact_trust",
      recipientUserId: "u1",
      recipientDeviceId: "d1",
      messageType: 1,
      ciphertextBase64: "AA==",
      attempts: 1,
      nextRetryAt: now - 1,
      createdAt: now - CONTROL_OUTBOX_TTL_MS,
    });
    await store.enqueue({
      id: "exhausted",
      kind: "group_skdm",
      recipientUserId: "u1",
      recipientDeviceId: "d1",
      messageType: 1,
      ciphertextBase64: "AA==",
      attempts: CONTROL_OUTBOX_MAX_ATTEMPTS,
      nextRetryAt: now - 1,
      createdAt: now - 1000,
    });
    for (let i = 0; i < 4; i++) {
      await store.enqueue({
        id: "live-" + i,
        kind: "contact_trust",
        recipientUserId: "u1",
        recipientDeviceId: "d2",
        messageType: 1,
        ciphertextBase64: "AA==",
        attempts: 1,
        nextRetryAt: now - 1,
        createdAt: now - 1000 + i * 10,
      });
    }

    const removed = await store.prune(now, 2);
    expect(removed).toBe(4);
    expect([...store.rows.keys()].sort()).toEqual(["live-2", "live-3"]);
  });

  it("removes a row once failed attempts reach CONTROL_OUTBOX_MAX_ATTEMPTS", async () => {
    const now = 1_700_000_000_000;
    const store = new MemorySealedControlOutboxStore();
    await store.enqueue({
      id: "almost-done",
      kind: "contact_trust",
      recipientUserId: "u1",
      recipientDeviceId: "d1",
      messageType: 1,
      ciphertextBase64: "AA==",
      attempts: CONTROL_OUTBOX_MAX_ATTEMPTS - 1,
      nextRetryAt: now - 1,
      createdAt: now - 1000,
    });

    const sender = new SealedControlSender({
      messagesApi: { send: vi.fn() },
      store,
      clock: () => now,
    });
    sender.setSealedSender(
      makeSealedMock(async () => {
        throw new Error("delivery key missing");
      }),
    );

    const res = await sender.flush("d1");
    expect(res).toEqual({ flushed: 0, waiting: 0 });
    expect(store.rows.size).toBe(0);
  });

  it("purgeForDevice removes only the revoked device rows", async () => {
    const now = 1_700_000_000_000;
    const store = new MemorySealedControlOutboxStore();
    await store.enqueue({
      id: "a1",
      kind: "contact_trust",
      recipientUserId: "u1",
      recipientDeviceId: "dev-revoked",
      messageType: 1,
      ciphertextBase64: "AA==",
      attempts: 1,
      nextRetryAt: now,
      createdAt: now,
    });
    await store.enqueue({
      id: "b1",
      kind: "group_skdm",
      recipientUserId: "u1",
      recipientDeviceId: "dev-active",
      messageType: 1,
      ciphertextBase64: "AA==",
      attempts: 1,
      nextRetryAt: now,
      createdAt: now,
    });

    const sender = new SealedControlSender({
      messagesApi: { send: vi.fn() },
      store,
      clock: () => now,
    });
    expect(await sender.purgeForDevice("dev-revoked")).toBe(1);
    expect([...store.rows.keys()]).toEqual(["b1"]);
  });

  it("coalesces concurrent flush(devA) and flush(devB) without dropping devB", async () => {
    const now = 1_700_000_000_000;
    const store = new MemorySealedControlOutboxStore();
    await store.enqueue({
      id: "row-a",
      kind: "contact_trust",
      recipientUserId: "u1",
      recipientDeviceId: "dev-A",
      messageType: 1,
      ciphertextBase64: "QQ==",
      attempts: 1,
      nextRetryAt: now + 60_000,
      createdAt: now,
    });
    await store.enqueue({
      id: "row-b",
      kind: "group_skdm",
      recipientUserId: "u2",
      recipientDeviceId: "dev-B",
      messageType: 1,
      ciphertextBase64: "Qg==",
      attempts: 1,
      nextRetryAt: now + 60_000,
      createdAt: now + 1,
    });

    const devAGate = makeDeferred<void>();
    const devAStarted = makeDeferred<void>();
    const sentDevices: string[] = [];

    const sender = new SealedControlSender({
      messagesApi: { send: vi.fn() },
      store,
      clock: () => now,
    });
    sender.setSealedSender(
      makeSealedMock(async (args) => {
        sentDevices.push(args.recipientDeviceId);
        if (args.recipientDeviceId === "dev-A") {
          devAStarted.resolve();
          await devAGate.promise;
        }
        return { envelopeId: "env-" + args.recipientDeviceId };
      }),
    );

    const pA = sender.flush("dev-A");
    await devAStarted.promise;
    const pB = sender.flush("dev-B");
    devAGate.resolve();

    const [resA, resB] = await Promise.all([pA, pB]);
    expect(sentDevices).toEqual(["dev-A", "dev-B"]);
    expect(resA.flushed).toBe(2);
    expect(resB.flushed).toBe(2);
    expect(store.rows.size).toBe(0);
  });

  it("SqlSealedControlOutboxStore enforces TTL, attempt cap, row cap, and purgeForDevice in SQLite", async () => {
    const db = new SqliteCliDatabase();
    try {
      await new MigrationRunner().runMigrations(db);
      const store = new SqlSealedControlOutboxStore(db);
      const now = 1_700_000_000_000;

      await store.enqueue({
        id: "sql-expired",
        kind: "contact_trust",
        recipientUserId: "u1",
        recipientDeviceId: "d1",
        messageType: 1,
        ciphertextBase64: "AA==",
        attempts: 1,
        nextRetryAt: now - 10,
        createdAt: now - CONTROL_OUTBOX_TTL_MS - 1,
      });
      await store.enqueue({
        id: "sql-exhausted",
        kind: "group_skdm",
        recipientUserId: "u1",
        recipientDeviceId: "d1",
        messageType: 1,
        ciphertextBase64: "AA==",
        attempts: CONTROL_OUTBOX_MAX_ATTEMPTS,
        nextRetryAt: now - 10,
        createdAt: now - 100,
      });
      await store.enqueue({
        id: "sql-revoked",
        kind: "contact_trust",
        recipientUserId: "u1",
        recipientDeviceId: "d-revoked",
        messageType: 1,
        ciphertextBase64: "AA==",
        attempts: 1,
        nextRetryAt: now - 10,
        createdAt: now - 50,
      });
      await store.enqueue({
        id: "sql-old",
        kind: "contact_trust",
        recipientUserId: "u1",
        recipientDeviceId: "d-keep",
        messageType: 1,
        ciphertextBase64: "AA==",
        attempts: 1,
        nextRetryAt: now - 10,
        createdAt: now - 40,
      });
      await store.enqueue({
        id: "sql-new",
        kind: "group_skdm",
        recipientUserId: "u1",
        recipientDeviceId: "d-keep",
        messageType: 1,
        ciphertextBase64: "AA==",
        attempts: 1,
        nextRetryAt: now - 10,
        createdAt: now - 10,
      });

      const before = await store.listDue(now);
      expect(before.map((r) => r.id)).toEqual(["sql-revoked", "sql-old", "sql-new"]);

      expect(await store.purgeForDevice("d-revoked")).toBe(1);
      expect(await store.prune(now, 1)).toBe(3);

      const after = await store.listDue(now);
      expect(after.map((r) => r.id)).toEqual(["sql-new"]);
    } finally {
      await db.close();
    }
  });
});
