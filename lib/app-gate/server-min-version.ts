/**
 * P2-15: proactive, offline-safe startup check against GET /v1/server/info. When the server reports a
 * minClientVersion newer than this build, the full-screen "Update required" gate opens before any API or
 * SignalR call fails with 426. Any failure (offline, timeout, non-200, malformed body, missing field, or
 * an up-to-date app) does nothing, so an offline user is never locked out.
 */
import { markUpgradeRequired } from "@/lib/app-gate/app-gate";
import { serverInfoUrl } from "@/lib/servers/server-info";
import { isOlderVersion } from "@/lib/version/semver";

export type MinVersionFetch = (url: string) => Promise<{ status: number; text(): Promise<string> }>;

export type CheckServerMinVersionDeps = {
  baseUrl: string;
  clientVersion: string;
  fetchFn: MinVersionFetch;
};

/** Resolves to the minVersion that opened the gate, or null when nothing was done. Never rejects. */
export async function checkServerMinVersion(deps: CheckServerMinVersionDeps): Promise<string | null> {
  try {
    if (!deps.baseUrl) return null;
    const res = await deps.fetchFn(serverInfoUrl(deps.baseUrl));
    if (res.status !== 200) return null;
    const body = JSON.parse(await res.text()) as { minClientVersion?: unknown } | null;
    const min = body && typeof body === "object" ? body.minClientVersion : undefined;
    if (typeof min !== "string" || !isOlderVersion(deps.clientVersion, min)) return null;
    markUpgradeRequired(JSON.stringify({ error: "UPGRADE_REQUIRED", minVersion: min }));
    return min;
  } catch {
    return null;
  }
}

let ranThisLaunch = false;

/** Runs the check at most once per app launch (subsequent calls resolve null). */
export function checkServerMinVersionOnce(deps: CheckServerMinVersionDeps): Promise<string | null> {
  if (ranThisLaunch) return Promise.resolve(null);
  ranThisLaunch = true;
  return checkServerMinVersion(deps);
}

/** Tests only. */
export function resetServerMinVersionCheckForTests(): void {
  ranThisLaunch = false;
}
