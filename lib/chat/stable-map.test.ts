/** createStableMapper keeps derived row identity (milestone 1: no needless list re-renders). */
import { describe, expect, it, vi } from "vitest";

import { createContextualStableMapper, createStableMapper } from "@/lib/chat/stable-map";

type Row = { id: string; status: string; extra?: object };

const mapper = () => {
  const build = vi.fn((r: Row) => ({ key: r.id, label: `${r.id}:${r.status}` }));
  const map = createStableMapper<Row, { key: string; label: string }>(
    (r) => r.id,
    (r) => [r.status, r.extra],
    build,
  );
  return { map, build };
};

describe("createStableMapper", () => {
  it("returns the same array when nothing changed", () => {
    const { map, build } = mapper();
    const rows = [{ id: "a", status: "sent" }, { id: "b", status: "sent" }];
    const first = map(rows);
    const second = map(rows.map((r) => ({ ...r }))); // fresh objects, same inputs
    expect(second).toBe(first);
    expect(build).toHaveBeenCalledTimes(2);
  });

  it("rebuilds only the changed row; unchanged rows keep their identity", () => {
    const { map, build } = mapper();
    const first = map([{ id: "a", status: "sent" }, { id: "b", status: "sent" }]);
    const second = map([{ id: "a", status: "sent" }, { id: "b", status: "delivered" }]);
    expect(second).not.toBe(first);
    expect(second[0]).toBe(first[0]);
    expect(second[1]).not.toBe(first[1]);
    expect(second[1]?.label).toBe("b:delivered");
    expect(build).toHaveBeenCalledTimes(3);
  });

  it("appending a row keeps the old rows; object inputs compare by identity", () => {
    const { map } = mapper();
    const extra = {};
    const first = map([{ id: "a", status: "s", extra }]);
    const second = map([{ id: "a", status: "s", extra }, { id: "b", status: "s" }]);
    expect(second[0]).toBe(first[0]);
    const third = map([{ id: "a", status: "s", extra: {} }, { id: "b", status: "s" }]);
    expect(third[0]).not.toBe(second[0]);
    expect(third[1]).toBe(second[1]);
  });

  it("removed rows are forgotten (re-adding builds again)", () => {
    const { map, build } = mapper();
    map([{ id: "a", status: "s" }]);
    map([]);
    map([{ id: "a", status: "s" }]);
    expect(build).toHaveBeenCalledTimes(2);
  });
});

describe("createContextualStableMapper (PERF-17)", () => {
  type Ctx = { sender: string; tags: Record<string, readonly string[]> };

  const contextualMapper = () => {
    const build = vi.fn((r: Row, ctx: Ctx) => ({
      key: r.id,
      label: `${ctx.sender}:${r.status}:${(ctx.tags[r.id] ?? []).join(",")}`,
    }));
    const map = createContextualStableMapper<Row, Ctx, { key: string; label: string }>(
      (r) => r.id,
      (r, ctx) => [r.status, ctx.sender, ctx.tags[r.id]],
      build,
    );
    return { map, build };
  };

  it("keeps array and row identity when explicit context values are unchanged", () => {
    const { map, build } = contextualMapper();
    const sharedTags = ["ok"];
    const rows: Row[] = [
      { id: "m1", status: "sent" },
      { id: "m2", status: "delivered" },
    ];
    const first = map(rows, { sender: "Alice", tags: { m1: sharedTags } });
    const second = map(
      rows.map((r) => ({ ...r })),
      { sender: "Alice", tags: { m1: sharedTags } }, // fresh wrapper object, same field refs
    );
    expect(second).toBe(first);
    expect(second[0]).toBe(first[0]);
    expect(second[1]).toBe(first[1]);
    expect(build).toHaveBeenCalledTimes(2);
  });

  it("rebuilds only the row whose explicit context entry changed", () => {
    const { map, build } = contextualMapper();
    const m1Tags = ["pin"];
    const rows: Row[] = [
      { id: "m1", status: "sent" },
      { id: "m2", status: "sent" },
    ];
    const first = map(rows, { sender: "Alice", tags: { m1: m1Tags } });
    const second = map(rows, { sender: "Alice", tags: { m1: m1Tags, m2: ["star"] } });
    expect(second).not.toBe(first);
    expect(second[0]).toBe(first[0]);
    expect(second[1]).not.toBe(first[1]);
    expect(second[1]?.label).toBe("Alice:sent:star");
    expect(build).toHaveBeenCalledTimes(3);
  });

  it("rebuilds all rows when shared context changes and forgets removed rows", () => {
    const { map, build } = contextualMapper();
    const rows: Row[] = [{ id: "m1", status: "sent" }, { id: "m2", status: "sent" }];
    const first = map(rows, { sender: "Alice", tags: {} });
    const renamed = map(rows, { sender: "Bob", tags: {} });
    expect(renamed[0]).not.toBe(first[0]);
    expect(renamed[1]).not.toBe(first[1]);
    expect(renamed[0]?.label).toBe("Bob:sent:");
    expect(build).toHaveBeenCalledTimes(4);

    map([], { sender: "Bob", tags: {} });
    map([{ id: "m1", status: "sent" }], { sender: "Bob", tags: {} });
    expect(build).toHaveBeenCalledTimes(5);
  });

  it("does not mutate input arrays or context objects", () => {
    const { map } = contextualMapper();
    const rows: Row[] = Object.freeze([
      Object.freeze({ id: "m1", status: "sent" }),
    ]) as unknown as Row[];
    const ctx: Ctx = Object.freeze({
      sender: "Alice",
      tags: Object.freeze({ m1: Object.freeze(["x"]) }),
    });
    const out = map(rows, ctx);
    expect(out).toHaveLength(1);
    expect(out[0]?.label).toBe("Alice:sent:x");
  });
});
