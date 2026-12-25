/**
 * Shared server-E2E test hooks, clock offset, SignalR stub, and pump helpers.
 */
import { CLIENT_VERSION, CLIENT_VERSION_HEADER } from "@/lib/config";

/** SignalR is not used: tests pull explicitly. All setters are no-ops. */
export function signalrStub() {
  return new Proxy(
    {
      runWithTransportPaused: async <T>(fn: () => Promise<T>) => fn(),
      isConnected: () => false,
    } as Record<string, unknown>,
    {
      get(target, prop: string) {
        if (prop in target) return target[prop];
        return () => undefined;
      },
    },
  ) as never;
}

/**
 * Client-side view of the server's test clock (POST /v1/test-hooks/clock). Tests that shift the
 * server clock set the same offset here so device-list activation is derived consistently, and
 * reset both afterwards (`setE2eClockOffset(0)`).
 */
export const e2eClock = { offsetMs: 0, now: () => Date.now() + e2eClock.offsetMs };

export async function setE2eClockOffset(apiUrl: string, offsetMs: number): Promise<void> {
  const res = await fetch(`${apiUrl}/test-hooks/clock`, {
    method: "POST",
    headers: { "Content-Type": "application/json", [CLIENT_VERSION_HEADER]: CLIENT_VERSION },
    body: JSON.stringify({ offsetMs }),
  });
  if (res.status !== 204 && res.status !== 200) throw new Error(`test clock hook failed: ${res.status}`);
  e2eClock.offsetMs = offsetMs;
}

/** Withholding simulation: GET /membership for `viewerUserId` stops at `maxEpoch` (null resets). */
export async function hideGroupMembership(apiUrl: string, groupId: string, viewerUserId: string, maxEpoch: number | null): Promise<void> {
  const res = await fetch(`${apiUrl}/test-hooks/groups/hide-membership`, {
    method: "POST",
    headers: { "Content-Type": "application/json", [CLIENT_VERSION_HEADER]: CLIENT_VERSION },
    body: JSON.stringify({ groupId, viewerUserId, maxEpoch }),
  });
  if (res.status !== 204) throw new Error(`hide membership hook failed: ${res.status}`);
}

/** Malicious-server simulation: add `userId` to the group's member rows with no signed statement. */
export async function addGhostGroupMember(apiUrl: string, groupId: string, userId: string): Promise<void> {
  const res = await fetch(`${apiUrl}/test-hooks/groups/ghost-member`, {
    method: "POST",
    headers: { "Content-Type": "application/json", [CLIENT_VERSION_HEADER]: CLIENT_VERSION },
    body: JSON.stringify({ groupId, userId }),
  });
  if (res.status !== 204) throw new Error(`ghost member hook failed: ${res.status}`);
}

let counter = 0;
export function uniqueUsername(label: string) {
  counter += 1;
  return `e2e${label.replace(/[^a-z0-9]/gi, "").toLowerCase().slice(0, 8)}${Date.now().toString(36)}${counter}${Math.random().toString(36).slice(2, 6)}`.slice(0, 30);
}

export interface PumpableStack {
  syncService: {
    pullPending(): Promise<unknown>;
    whenReceiptsFlushed(): Promise<unknown>;
  };
  messagesApi: {
    getPending(): Promise<{ length: number }>;
  };
}

/**
 * Deliver everything: each stack pulls its inbox until a full round makes no
 * progress (control replies can trigger more traffic).
 */
export async function pumpAll(stacks: PumpableStack[], maxRounds = 8): Promise<void> {
  for (let round = 0; round < maxRounds; round++) {
    let pending = 0;
    for (const s of stacks) {
      await s.syncService.pullPending();
    }
    // Delivery / read receipts go out in the background (never inside the inbox loop): let
    // them reach the server before deciding whether anything is still pending.
    for (const s of stacks) {
      await s.syncService.whenReceiptsFlushed();
    }
    for (const s of stacks) {
      pending += await countPending(s);
    }
    if (pending === 0) return;
  }
}

/**
 * The pending check is a background request, so a send that runs in the
 * background on the same client (a receipt after a media download, for
 * example) can abort it on purpose. That is not a failure: ask again.
 */
async function countPending(s: PumpableStack, attempts = 5): Promise<number> {
  for (let i = 1; ; i++) {
    try {
      return (await s.messagesApi.getPending()).length;
    } catch (e) {
      const aborted = /aborted/i.test((e as Error).message);
      if (!aborted || i >= attempts) throw e;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}
