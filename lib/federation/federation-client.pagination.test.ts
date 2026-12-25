import { describe, expect, it, vi } from "vitest";
import {
  FederationClient,
  type FederatedGroupOpPayload,
  type FederationClientTransport,
} from "@/lib/federation/federation-client";
import type { IFederatedServerTrustStore } from "@/lib/federation/federated-trust-store";

const GROUP_ID = "11111111-1111-4111-8111-111111111111";

function makeOp(epoch: number): FederatedGroupOpPayload {
  return {
    epoch,
    bodyBase64: "AQID",
    signatureBase64: "BAUG",
    signerUserId: "22222222-2222-4222-8222-222222222222",
    signerDeviceId: "33333333-3333-4333-8333-333333333333",
  };
}

function makeClient(getJson: FederationClientTransport["getJson"]) {
  const transport: FederationClientTransport = {
    getJson,
    postJson: vi.fn(),
    getBinary: vi.fn(),
  };
  const trustStore = {} as IFederatedServerTrustStore;
  return new FederationClient(transport, trustStore);
}

describe("FederationClient.fetchFederatedGroupOps pagination (PERF-22)", () => {
  it("loops across pages until hasMore is false and deduplicates by epoch", async () => {
    const all = Array.from({ length: 450 }, (_, i) => makeOp(i + 1));
    const paths: string[] = [];
    const client = makeClient(async <T>(path: string) => {
      paths.push(path);
      const url = new URL(path, "https://example.test");
      const after = Number(url.searchParams.get("afterEpoch") ?? "0");
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? "200")));
      const slice = all.filter((o) => o.epoch > after).slice(0, limit);
      const hasMore = slice.length > 0 && slice[slice.length - 1]!.epoch < all.length;
      return {
        groupId: GROUP_ID,
        homeServerDomain: "server-a.example",
        members: [],
        ops: slice,
        hasMore,
        nextAfterEpoch: hasMore ? slice[slice.length - 1]!.epoch : null,
      } as T;
    });

    const res = await client.fetchFederatedGroupOps(GROUP_ID, "server-a.example", 0, 999);
    expect(res.ops).toHaveLength(450);
    expect(res.ops.map((o) => o.epoch)).toEqual(all.map((o) => o.epoch));
    expect(res.hasMore).toBe(false);
    expect(res.nextAfterEpoch).toBeNull();
    expect(paths).toEqual([
      `/federation/groups/${GROUP_ID}/ops?homeServerDomain=server-a.example&afterEpoch=0&limit=200`,
      `/federation/groups/${GROUP_ID}/ops?homeServerDomain=server-a.example&afterEpoch=200&limit=200`,
      `/federation/groups/${GROUP_ID}/ops?homeServerDomain=server-a.example&afterEpoch=400&limit=200`,
    ]);
  });

  it("handles legacy servers omitting hasMore and stops on non-advancing nextAfterEpoch", async () => {
    const getJson = vi
      .fn()
      .mockResolvedValueOnce({
        groupId: GROUP_ID,
        homeServerDomain: "server-a.example",
        members: [],
        ops: [makeOp(1), makeOp(2)],
      })
      .mockResolvedValueOnce({
        groupId: GROUP_ID,
        homeServerDomain: "server-a.example",
        members: [],
        ops: [makeOp(5)],
        hasMore: true,
        nextAfterEpoch: 5,
      });

    const client = makeClient(getJson as FederationClientTransport["getJson"]);
    const legacy = await client.fetchFederatedGroupOps(GROUP_ID, "server-a.example");
    expect(legacy.ops.map((o) => o.epoch)).toEqual([1, 2]);
    expect(getJson).toHaveBeenCalledTimes(1);

    const stuck = await client.fetchFederatedGroupOps(GROUP_ID, "server-a.example", 5);
    expect(stuck.ops.map((o) => o.epoch)).toEqual([5]);
    expect(getJson).toHaveBeenCalledTimes(2);
  });
});
