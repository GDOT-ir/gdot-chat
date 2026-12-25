import { describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api/api-client";
import {
  isPermanentSendError,
  MemoryPendingOutgoingSendStore,
  SendRetryService,
} from "./send-retry";

describe("SEC-38: permanent send error handling (507 RECIPIENT_INBOX_FULL)", () => {
  it("recognizes HTTP 507 and RECIPIENT_INBOX_FULL as permanent, not transient errors", () => {
    expect(isPermanentSendError(new ApiError('{"error":"RECIPIENT_INBOX_FULL"}', 507))).toBe(true);
    expect(isPermanentSendError(new ApiError("RECIPIENT_INBOX_FULL", 400))).toBe(true);
    expect(isPermanentSendError(new ApiError("Too Many Requests", 429))).toBe(false);
    expect(isPermanentSendError(new ApiError("Service Unavailable", 503))).toBe(false);
    expect(isPermanentSendError(new Error("Network offline"))).toBe(false);
  });

  it("removes queued send and calls onGiveUp immediately without retrying on 507", async () => {
    const store = new MemoryPendingOutgoingSendStore();
    await store.enqueue({
      clientMessageId: "c1",
      localMessageId: "m1",
      conversationId: "conv1",
      plaintext: "hello",
      createdAt: 1000,
      nextAttemptAt: 1000,
    });

    const deliver = vi.fn().mockRejectedValue(new ApiError('{"error":"RECIPIENT_INBOX_FULL"}', 507));
    const onGiveUp = vi.fn().mockResolvedValue(undefined);
    const service = new SendRetryService({
      store,
      getConversation: async () => ({ id: "conv1" } as never),
      deliver,
      onGiveUp,
      clock: () => 2000,
      maxAttempts: 5,
    });

    const sent = await service.flushDue();
    expect(sent).toBe(0);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(onGiveUp).toHaveBeenCalledWith("m1");
    expect(await store.get("c1")).toBeNull();
  });
});
