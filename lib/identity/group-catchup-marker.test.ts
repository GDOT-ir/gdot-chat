import { describe, expect, it } from "vitest";

import { GROUPS_CAUGHT_UP_PREFIX, groupCatchUpMarker } from "@/lib/identity/group-catchup-marker";

function memoryStorage() {
  const m = new Map<string, string>();
  return { m, getItem: async (k: string) => m.get(k) ?? null, setItem: async (k: string, v: string) => void m.set(k, v) };
}

describe("groupCatchUpMarker", () => {
  it("is per device, survives a new marker instance (app restart) and ignores id case", async () => {
    const storage = memoryStorage();
    const a = crypto.randomUUID();
    const b = crypto.randomUUID();
    const first = groupCatchUpMarker(storage);
    expect(await first.has(a)).toBe(false);
    await first.mark(a.toUpperCase());
    const restarted = groupCatchUpMarker(storage);
    expect(await restarted.has(a)).toBe(true);
    expect(await restarted.has(b)).toBe(false);
    expect([...storage.m.keys()]).toEqual([GROUPS_CAUGHT_UP_PREFIX + a]);
    expect([...storage.m.values()]).toEqual(["1"]);
  });
});
