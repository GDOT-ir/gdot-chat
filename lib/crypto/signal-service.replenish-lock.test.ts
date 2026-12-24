import { describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/api/api-client";
import { DbLockedError } from "@/lib/db/db-errors";
import { SignalService } from "@/lib/crypto/signal-service";

describe("SignalService replenish quiet cancel", () => {
  it("does not retry when replenish hits DB_LOCKED", async () => {
    const replenish = vi.fn(async () => {
      throw new DbLockedError();
    });
    const svc = new SignalService(
      {} as never,
      {} as never,
      {} as never,
      { replenishOneTimePreKeys: replenish } as never,
      {} as never,
    );
    await expect(svc.replenishLocalPreKeysIfNeeded()).resolves.toBeUndefined();
    expect(replenish).toHaveBeenCalledTimes(1);
  });

  it("skips prekey generation and upload while this device is PENDING (SEC-26)", async () => {
    const replenish = vi.fn(async () => undefined);
    const svc = new SignalService(
      {} as never,
      {} as never,
      {} as never,
      { replenishOneTimePreKeys: replenish } as never,
      {} as never,
      { isDevicePending: async () => true },
    );
    await expect(svc.replenishLocalPreKeysIfNeeded()).resolves.toBeUndefined();
    expect(replenish).not.toHaveBeenCalled();
  });

  it("treats 403 DEVICE_PENDING as a benign no-op with no retry and no warning", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const replenish = vi.fn(async () => {
      throw new ApiError("DEVICE_PENDING: this device is pending until it is activated", 403);
    });
    const svc = new SignalService(
      {} as never,
      {} as never,
      {} as never,
      { replenishOneTimePreKeys: replenish } as never,
      {} as never,
    );
    try {
      await expect(svc.replenishLocalPreKeysIfNeeded()).resolves.toBeUndefined();
      expect(replenish).toHaveBeenCalledTimes(1);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("still retries once on non-pending transient errors", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const replenish = vi
      .fn()
      .mockRejectedValueOnce(new ApiError("temporarily unavailable", 503))
      .mockResolvedValueOnce(undefined);
    const svc = new SignalService(
      {} as never,
      {} as never,
      {} as never,
      { replenishOneTimePreKeys: replenish } as never,
      {} as never,
    );
    try {
      await expect(svc.replenishLocalPreKeysIfNeeded()).resolves.toBeUndefined();
      expect(replenish).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });
});
