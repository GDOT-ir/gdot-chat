/** createStableMapper keeps derived row identity (milestone 1: no needless list re-renders). */
import { describe, expect, it, vi } from "vitest";

import { createStableMapper } from "@/lib/chat/stable-map";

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
