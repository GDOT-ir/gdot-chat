/** Not-queued marking: the screen restores the draft only when nothing was stored. */
import { describe, expect, it } from "vitest";

import { isSendNotQueued, markSendNotQueued } from "@/lib/session/send-errors";

describe("send-errors", () => {
  it("marks an Error object in place", () => {
    const e = new Error("too long");
    expect(markSendNotQueued(e)).toBe(e);
    expect(isSendNotQueued(e)).toBe(true);
  });

  it("wraps a non-object into a marked Error", () => {
    const wrapped = markSendNotQueued("guard");
    expect(wrapped).toBeInstanceOf(Error);
    expect((wrapped as Error).message).toBe("guard");
    expect(isSendNotQueued(wrapped)).toBe(true);
    expect(isSendNotQueued(markSendNotQueued(undefined))).toBe(true);
  });

  it("unmarked errors (a stored send that failed on the wire) are not 'not queued'", () => {
    expect(isSendNotQueued(new Error("network"))).toBe(false);
    expect(isSendNotQueued(null)).toBe(false);
    expect(isSendNotQueued("x")).toBe(false);
  });
});
