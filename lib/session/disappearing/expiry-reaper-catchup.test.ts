import { describe, expect, it, vi } from "vitest";
import { catchUpExpiryReaperOnUnlock } from "./expiry-reaper-catchup";

describe("catchUpExpiryReaperOnUnlock (NSFileProtectionComplete lock catch-up)", () => {
  it("runs native reaper then reloads manifest on unlock", async () => {
    const order: string[] = [];
    const res = await catchUpExpiryReaperOnUnlock({
      runNativeReaper: async () => {
        order.push("reap");
        return { shreddedBuckets: 1, deletedFiles: 2, clearedNotifications: true, deferredDueToLock: false };
      },
      reloadManifest: async () => {
        order.push("reload");
      },
    });
    expect(order).toEqual(["reap", "reload"]);
    expect(res).toEqual({ nativeReaped: true, manifestReloaded: true });
  });

  it("handles locked-state native reaper errors gracefully and still reloads manifest", async () => {
    const reloadManifest = vi.fn(async () => undefined);
    const res = await catchUpExpiryReaperOnUnlock({
      runNativeReaper: async () => {
        throw new Error("NSFileReadNoPermissionError: file locked");
      },
      reloadManifest,
    });
    expect(reloadManifest).toHaveBeenCalledTimes(1);
    expect(res).toEqual({ nativeReaped: false, manifestReloaded: true });
  });

  it("retries cleanly on subsequent unlock after a locked failure", async () => {
    let locked = true;
    const deleted: string[] = [];
    const fileId = crypto.randomUUID();

    const run = () =>
      catchUpExpiryReaperOnUnlock({
        runNativeReaper: async () => {
          if (locked) throw new Error("locked");
          deleted.push(fileId);
        },
        reloadManifest: async () => undefined,
      });

    const first = await run();
    expect(first.nativeReaped).toBe(false);
    expect(deleted).toEqual([]);

    locked = false;
    const second = await run();
    expect(second.nativeReaped).toBe(true);
    expect(deleted).toEqual([fileId]);
  });
});
