/**
 * FEAT-29 Option 3: Pure helpers + lightweight change bus for group invite requests.
 */
import type { StoredMembershipOp } from "@/lib/identity/group-membership";
import { decodeMembershipBody } from "@/lib/identity/group-membership";

export type GroupInviteState = "accepted" | "pending";

type Listener = () => void;
const listeners = new Set<Listener>();

export function emitGroupInvitesChanged(): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      // Never let a UI subscriber break sync/storage updates.
    }
  }
}

export function onGroupInvitesChanged(fn: Listener): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/**
 * Resolves who added `me` to a group.
 * Prefers the newest signed `add` or `rejoin` statement targeting `me` (signerUserId), then
 * the signed `genesis` statement's signerUserId, and finally the server summary's creator.
 */
export function resolveGroupAdderUserId(params: {
  ops?: readonly StoredMembershipOp[];
  me: string;
  fallbackCreatorUserId?: string | null;
}): string {
  const meLower = params.me.toLowerCase();
  const ops = params.ops ?? [];
  let genesisSigner = "";

  for (let i = ops.length - 1; i >= 0; i--) {
    const op = ops[i]!;
    let decoded;
    try {
      decoded = decodeMembershipBody(op.body);
    } catch {
      continue;
    }
    if (
      (decoded.op === "add" || decoded.op === "rejoin") &&
      decoded.subjectUserId?.toLowerCase() === meLower
    ) {
      return op.signerUserId;
    }
    if (!genesisSigner && decoded.op === "genesis") {
      genesisSigner = op.signerUserId;
    }
  }

  return genesisSigner || params.fallbackCreatorUserId || "";
}
