import { act, renderHook, waitFor } from "@testing-library/react-native";

import { useGroups } from "@/hooks/use-groups";
import { useAppServices } from "@/lib/services/app-services-context";
import { appLockStore } from "@/lib/session/app-lock-store";
import { randomId } from "../ui/helpers";

jest.mock("@/lib/services/app-services-context", () => ({
  useAppServices: jest.fn(),
}));

function group() {
  return {
    id: randomId("group"),
    encryptedMetadataBase64: null,
    createdByUserId: randomId("user"),
    createdAt: "2026-01-01T00:00:00Z",
    lastActivityAt: "2026-01-01T00:00:00Z",
    memberCount: 1,
    myRole: "member",
  };
}

beforeEach(() => {
  appLockStore.unlock();
});

describe("FEAT-60 useGroups pagination information", () => {
  it("passes first, middle and final page cursors to group synchronization", async () => {
    const pages = [
      { items: [group()], nextCursor: randomId("cursor") },
      { items: [group()], nextCursor: randomId("cursor") },
      { items: [group()], nextCursor: null },
    ];
    const listMine = jest.fn();
    pages.forEach((p) => listMine.mockResolvedValueOnce(p));
    const syncFromSummaries = jest.fn(async () => []);
    (useAppServices as jest.Mock).mockReturnValue({ groupsApi: { listMine }, groupSyncService: { syncFromSummaries } });

    const { result } = await renderHook(() => useGroups());
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => { await result.current.loadMore(); });
    await act(async () => { await result.current.loadMore(); });

    expect(syncFromSummaries).toHaveBeenNthCalledWith(1, pages[0].items, {
      skipUnchanged: true,
      page: { nextCursor: pages[0].nextCursor },
    });
    expect(syncFromSummaries).toHaveBeenNthCalledWith(2, pages[1].items, {
      skipUnchanged: true,
      page: { nextCursor: pages[1].nextCursor, after: pages[0].nextCursor },
    });
    expect(syncFromSummaries).toHaveBeenNthCalledWith(3, pages[2].items, {
      skipUnchanged: true,
      page: { nextCursor: null, after: pages[1].nextCursor },
    });
  });

  it("passes a null cursor when the first page is the complete list", async () => {
    const items = [group()];
    const listMine = jest.fn(async () => ({ items, nextCursor: null }));
    const syncFromSummaries = jest.fn(async () => []);
    (useAppServices as jest.Mock).mockReturnValue({ groupsApi: { listMine }, groupSyncService: { syncFromSummaries } });

    const { result } = await renderHook(() => useGroups());
    await waitFor(() => expect(syncFromSummaries).toHaveBeenCalledWith(items, {
      skipUnchanged: true,
      page: { nextCursor: null },
    }));
    expect(result.current.hasMore).toBe(false);
  });
});
