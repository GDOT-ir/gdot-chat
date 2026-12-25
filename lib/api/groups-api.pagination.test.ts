import { describe, expect, it, vi } from "vitest";
import type { ApiClient } from "@/lib/api/api-client";
import { GroupsApi, type GroupMembershipOp } from "@/lib/api/groups-api";

function makeOp(epoch: number): GroupMembershipOp {
  return {
    epoch,
    bodyBase64: "AQID",
    signatureBase64: "BAUG",
    signerUserId: "00000000-0000-0000-0000-000000000001",
    signerDeviceId: "00000000-0000-0000-0000-000000000002",
  };
}

describe("GroupsApi membership pagination (PERF-22)", () => {
  it("loops across multiple pages using X-Has-More and X-Next-After-Epoch until exhausted", async () => {
    const all = Array.from({ length: 450 }, (_, i) => makeOp(i + 1));
    const calls: string[] = [];
    const api = {
      get: vi.fn(),
      getWithResponseHeaders: vi.fn(async (path: string) => {
        calls.push(path);
        const url = new URL(path, "https://example.test");
        const after = Number(url.searchParams.get("afterEpoch") ?? "0");
        const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? "200")));
        const slice = all.filter((o) => o.epoch > after).slice(0, limit);
        const hasMore = slice.length > 0 && slice[slice.length - 1]!.epoch < all.length;
        return {
          data: slice,
          headers: {
            "x-has-more": hasMore ? "true" : "false",
            "x-next-after-epoch": hasMore ? String(slice[slice.length - 1]!.epoch) : null,
          },
        };
      }),
    } as unknown as ApiClient;

    const groups = new GroupsApi(api);
    const result = await groups.listMembership("group-1");
    expect(result).toHaveLength(450);
    expect(result.map((o) => o.epoch)).toEqual(all.map((o) => o.epoch));
    expect(calls).toEqual([
      "/groups/group-1/membership?afterEpoch=0&limit=200",
      "/groups/group-1/membership?afterEpoch=200&limit=200",
      "/groups/group-1/membership?afterEpoch=400&limit=200",
    ]);
  });

  it("resumes from afterEpoch and stops on non-advancing cursor", async () => {
    const api = {
      get: vi.fn(),
      getWithResponseHeaders: vi.fn(async () => ({
        data: [makeOp(201)],
        headers: {
          "x-has-more": "true",
          "x-next-after-epoch": "200", // buggy non-advancing cursor
        },
      })),
    } as unknown as ApiClient;

    const groups = new GroupsApi(api);
    const result = await groups.listMembership("group-1", { afterEpoch: 200, limit: 999 });
    expect(result.map((o) => o.epoch)).toEqual([201]);
    expect(api.getWithResponseHeaders).toHaveBeenCalledTimes(1);
    expect(api.getWithResponseHeaders).toHaveBeenCalledWith(
      "/groups/group-1/membership?afterEpoch=200&limit=200",
      ["X-Has-More", "X-Next-After-Epoch"],
    );
  });

  it("falls back to single api.get when getWithResponseHeaders is unavailable", async () => {
    const api = {
      get: vi.fn(async () => [makeOp(1), makeOp(2)]),
    } as unknown as ApiClient;
    const groups = new GroupsApi(api);
    const result = await groups.listMembership("group-1");
    expect(result.map((o) => o.epoch)).toEqual([1, 2]);
  });
});
