/**
 * Shared ratchet helper for per-tracker-ID allow-list caps.
 *
 * Every tracker ID in an allow-list must have an explicit cap equal to its current count:
 *   - actual > cap  -> fail (a new exception was quietly added)
 *   - actual < cap  -> fail (a violation was fixed; lower the cap to lock in the improvement)
 *   - missing cap   -> fail (a new tracker ID was introduced without an explicit cap)
 *   - cap with 0    -> fail (stale cap entry should be removed)
 */
export interface AllowlistCapResult {
  actualCounts: Record<string, number>;
  overCap: string[];
  underCap: string[];
  uncappedTrackerIds: string[];
  staleCapIds: string[];
  ok: boolean;
}

export function checkAllowlistCaps(
  trackerIds: Iterable<string>,
  caps: Readonly<Record<string, number>>,
): AllowlistCapResult {
  const actualCounts: Record<string, number> = {};
  for (const id of trackerIds) {
    actualCounts[id] = (actualCounts[id] ?? 0) + 1;
  }

  const overCap: string[] = [];
  const underCap: string[] = [];
  const uncappedTrackerIds: string[] = [];
  const staleCapIds: string[] = [];

  for (const id of Object.keys(actualCounts).sort()) {
    const actual = actualCounts[id]!;
    if (!(id in caps)) {
      uncappedTrackerIds.push(id + " (actual=" + actual + ")");
      continue;
    }
    const cap = caps[id]!;
    if (actual > cap) {
      overCap.push(id + ": actual=" + actual + " > cap=" + cap);
    } else if (actual < cap) {
      underCap.push(id + ": actual=" + actual + " < cap=" + cap + " (lower the cap)");
    }
  }

  for (const id of Object.keys(caps).sort()) {
    if (!(id in actualCounts)) {
      staleCapIds.push(id + ": cap=" + caps[id] + " has 0 entries (remove stale cap)");
    }
  }

  const ok =
    overCap.length === 0 &&
    underCap.length === 0 &&
    uncappedTrackerIds.length === 0 &&
    staleCapIds.length === 0;

  return { actualCounts, overCap, underCap, uncappedTrackerIds, staleCapIds, ok };
}

export function formatAllowlistCapIssues(result: AllowlistCapResult): string[] {
  return [
    ...result.overCap,
    ...result.underCap,
    ...result.uncappedTrackerIds.map((x) => "uncapped: " + x),
    ...result.staleCapIds,
  ];
}
