import { describe, expect, it } from "vitest";

import { runLockShutdown } from "@/lib/session/lock-shutdown";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("runLockShutdown", () => {
  it("awaits preClose then stopSync before closeDb", async () => {
    const order: string[] = [];
    await runLockShutdown({
      preClose: async () => {
        order.push("pre-start");
        await delay(15);
        order.push("pre-end");
      },
      stopSync: async () => {
        order.push("stop-start");
        await delay(30);
        order.push("stop-end");
      },
      closeDb: async () => {
        order.push("close");
      },
    });
    expect(order).toEqual(["pre-start", "pre-end", "stop-start", "stop-end", "close"]);
  });

  it("still stops sync and closes when preClose or stopSync throws", async () => {
    let stopped = false;
    let closed = false;
    await runLockShutdown({
      preClose: async () => {
        throw new Error("sweep failed");
      },
      stopSync: async () => {
        stopped = true;
        throw new Error("stop failed");
      },
      closeDb: async () => {
        closed = true;
      },
    });
    expect(stopped).toBe(true);
    expect(closed).toBe(true);
  });
});
