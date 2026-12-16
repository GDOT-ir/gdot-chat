/**
 * System-line texts and dedupe keys for signed group membership (Phase 3 round 2 / 2b), shared by
 * the app wiring and the server-e2e client stack so both behave the same.
 */
import { formatGroupSystemMessage } from "@/lib/session/group-control-payload";

export const MEMBERSHIP_REJECTED_TEXT =
  "The server sent a member list for this group that is not properly signed. The last verified members stay in use.";

export const HIDDEN_CHANGES_TEXT =
  "The server may be hiding group changes: another member's phone has a newer or different member list than this one.";

export const STALE_SIGNER_TEXT =
  "A recent member change in this group was signed by a device its owner has since removed. Check the member list with an admin.";

export function membershipWarningNotice(
  groupId: string,
  info: { kind: "hidden_changes" | "diverged" | "stale_signer"; epoch: number },
): { text: string; key: string } {
  if (info.kind === "stale_signer") return { text: STALE_SIGNER_TEXT, key: `gm-stale:${groupId}:${info.epoch}` };
  // One line per group and reported epoch, whether the change is missing or different.
  return { text: HIDDEN_CHANGES_TEXT, key: `gm-hidden:${groupId}:${info.epoch}` };
}

export function memberLeftNotice(groupId: string, userId: string, epoch: number, name: string): { text: string; key: string } {
  return { text: formatGroupSystemMessage("left", name), key: `gm-left:${groupId}:${userId}:${epoch}` };
}
