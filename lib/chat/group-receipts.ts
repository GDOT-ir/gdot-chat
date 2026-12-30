import type { GroupReceiptAggregate } from "@/lib/db/group-receipt-store";

type BatchSource = {
  getGroupReceiptAggregates?: (
    groupId: string,
    clientMessageIds: readonly string[],
  ) => Promise<Map<string, GroupReceiptAggregate>> | Map<string, GroupReceiptAggregate> | null;
  getGroupReceiptAggregate: (
    groupId: string,
    clientMessageId: string,
  ) => Promise<GroupReceiptAggregate | null | undefined> | GroupReceiptAggregate | null | undefined;
};

/** The app service loads all receipts with one SQL query. */
export async function loadGroupReceipts(
  source: BatchSource,
  groupId: string,
  clientMessageIds: readonly string[],
): Promise<Map<string, GroupReceiptAggregate>> {
  if (typeof source.getGroupReceiptAggregates === "function") {
    if (clientMessageIds.length === 0) return new Map();
    return (await source.getGroupReceiptAggregates(groupId, clientMessageIds)) ?? new Map();
  }
  // Compatibility with callers that only expose the single-message API.
  const result = new Map<string, GroupReceiptAggregate>();
  for (const id of clientMessageIds) {
    const agg = await source.getGroupReceiptAggregate(groupId, id);
    if (agg) result.set(id, agg);
  }
  return result;
}
