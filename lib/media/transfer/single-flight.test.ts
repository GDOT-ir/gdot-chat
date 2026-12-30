import { describe, expect, it } from "vitest";

import {
  downloadFlightKey,
  joinFlight,
  runSingleFlight,
  uploadFlightKey,
} from "@/lib/media/transfer/single-flight";
import type { MediaTransferCtx } from "@/lib/media/transfer/types";

function ctx(): MediaTransferCtx {
  return { transferFlights: new Map() } as unknown as MediaTransferCtx;
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("media transfer single-flight", () => {
  it("a second caller for the same key joins the running transfer instead of starting another", async () => {
    const c = ctx();
    let starts = 0;
    const d = deferred<string>();
    const first = runSingleFlight(c, downloadFlightKey("a1"), () => {
      starts++;
      return d.promise;
    });
    const second = runSingleFlight(c, downloadFlightKey("a1"), () => {
      starts++;
      return Promise.resolve("other");
    });
    expect(starts).toBe(1);
    expect(second).toBe(first);
    d.resolve("done");
    expect(await first).toBe("done");
    expect(await second).toBe("done");
  });

  it("different attachments and download vs upload keys run independently", async () => {
    const c = ctx();
    let starts = 0;
    const d1 = deferred<void>();
    const d2 = deferred<void>();
    const d3 = deferred<void>();
    void runSingleFlight(c, downloadFlightKey("a1"), () => (starts++, d1.promise));
    void runSingleFlight(c, downloadFlightKey("a2"), () => (starts++, d2.promise));
    void runSingleFlight(c, uploadFlightKey("a1"), () => (starts++, d3.promise));
    expect(starts).toBe(3);
    d1.resolve();
    d2.resolve();
    d3.resolve();
  });

  it("clears the entry on success and on failure, so a later call starts a new transfer", async () => {
    const c = ctx();
    let starts = 0;
    await runSingleFlight(c, "k", async () => {
      starts++;
    });
    expect(c.transferFlights!.size).toBe(0);
    await expect(
      runSingleFlight(c, "k", async () => {
        starts++;
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(c.transferFlights!.size).toBe(0);
    await runSingleFlight(c, "k", async () => {
      starts++;
    });
    expect(starts).toBe(3);
  });

  it("a failure reaches every joiner", async () => {
    const c = ctx();
    const d = deferred<void>();
    const a = runSingleFlight(c, "k", () => d.promise);
    const b = runSingleFlight(c, "k", () => Promise.resolve());
    d.reject(new Error("network"));
    await expect(a).rejects.toThrow("network");
    await expect(b).rejects.toThrow("network");
  });

  it("after the lock clears the registry, a new call starts fresh and the old run does not remove it", async () => {
    const c = ctx();
    const old = deferred<void>();
    const oldRun = runSingleFlight(c, "k", () => old.promise);
    c.transferFlights!.clear(); // lock
    const fresh = deferred<void>();
    let freshStarted = false;
    const freshRun = runSingleFlight(c, "k", () => {
      freshStarted = true;
      return fresh.promise;
    });
    expect(freshStarted).toBe(true);
    old.resolve();
    await oldRun;
    expect(joinFlight(c, "k")).toBe(freshRun);
    fresh.resolve();
    await freshRun;
    expect(c.transferFlights!.size).toBe(0);
  });

  it("works without a registry (contexts built outside MediaTransferService)", async () => {
    const c = {} as MediaTransferCtx;
    expect(await runSingleFlight(c, "k", async () => 7)).toBe(7);
  });
});
