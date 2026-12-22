/**
 * P2-14: Tamper-proof approval-rule change history derived directly from a verified signed
 * device-list chain (`device_lists`). No separate audit table or server endpoint is needed: every
 * version's policy block and signer (MIK recovery code, DSK single device, or DSK2 co-signers) is
 * already cryptographically verified from version 1 onward.
 */
import { classifyPolicyChange } from "./transition";
import type { AddMode, DevicePolicy, ListSigner, RemoveByDevices, SignedDeviceList, SignerKind } from "./types";

export type PolicyChangeDirection = "looser" | "stricter";

export type PolicyHistoryEntry = {
  /** Device-list version where this policy change took effect. */
  version: number;
  /** Server-acknowledged Unix timestamp (ms) from the signed device list. */
  issuedAt: number;
  /** True when any field became weaker (requires MIK recovery code). */
  weakens: boolean;
  /** Summary direction: "looser" when weakens is true, otherwise "stricter". */
  direction: PolicyChangeDirection;
  before: DevicePolicy;
  after: DevicePolicy;
  /** Human-readable before → after lines for each changed field. */
  changes: string[];
  signerKind: SignerKind;
  /** Empty for MIK, one ID for DSK, two IDs for DSK2. */
  signerDeviceIds: string[];
  /**
   * Display label for the signer:
   *  - MIK: "Recovery code"
   *  - DSK/DSK2 with `deviceNames` provided (own account): resolved device name(s) or short ID
   *  - DSK/DSK2 without `deviceNames` (contact view): "Device" / "Two devices"
   */
  signerLabel: string;
};

export type ExtractPolicyHistoryOptions = {
  /**
   * Optional map of deviceId -> decrypted name (or null) for own-account history.
   * Omit for contacts so device names are never exposed.
   */
  deviceNames?: ReadonlyMap<string, string | null>;
  /** Optional current device ID (own account) used as a fallback when this device has no decrypted name. */
  thisDeviceId?: string;
};

function formatAddMode(mode: AddMode): string {
  return mode === "cosign" ? "two devices" : "waiting time";
}

function formatRemoveMode(mode: RemoveByDevices): string {
  return mode === "cosign" ? "on" : "off";
}

/** Human-readable diff lines for every policy field that changed between `before` and `after`. */
export function describePolicyChanges(before: DevicePolicy, after: DevicePolicy): string[] {
  const lines: string[] = [];
  if (before.pendingWindowHours !== after.pendingWindowHours) {
    lines.push("Waiting time: " + before.pendingWindowHours + " h → " + after.pendingWindowHours + " h");
  }
  if (before.addMode !== after.addMode) {
    lines.push("New devices: " + formatAddMode(before.addMode) + " → " + formatAddMode(after.addMode));
  }
  if (before.removeByDevices !== after.removeByDevices) {
    lines.push("Two-device removal: " + formatRemoveMode(before.removeByDevices) + " → " + formatRemoveMode(after.removeByDevices));
  }
  return lines;
}

function resolveOwnDeviceLabel(deviceId: string, options: ExtractPolicyHistoryOptions): string {
  const raw = options.deviceNames?.get(deviceId);
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (trimmed.length > 0) return trimmed;
  if (options.thisDeviceId && deviceId === options.thisDeviceId) return "This device";
  return "Device " + deviceId.slice(0, 8);
}

export function formatPolicySigner(
  signer: ListSigner,
  options?: ExtractPolicyHistoryOptions,
): { signerDeviceIds: string[]; signerLabel: string } {
  if (signer.kind === "MIK") {
    return { signerDeviceIds: [], signerLabel: "Recovery code" };
  }
  if (signer.kind === "DSK") {
    const signerDeviceIds = [signer.deviceId];
    const signerLabel = options?.deviceNames ? resolveOwnDeviceLabel(signer.deviceId, options) : "Device";
    return { signerDeviceIds, signerLabel };
  }
  const signerDeviceIds = [signer.deviceIdA, signer.deviceIdB];
  const signerLabel = options?.deviceNames
    ? resolveOwnDeviceLabel(signer.deviceIdA, options) + " & " + resolveOwnDeviceLabel(signer.deviceIdB, options)
    : "Two devices";
  return { signerDeviceIds, signerLabel };
}

/**
 * Walk a verified signed device-list chain and return every version where the approval policy
 * changed, ordered newest first (descending by `version`).
 */
export function extractPolicyHistory(
  chain: readonly SignedDeviceList[],
  options?: ExtractPolicyHistoryOptions,
): PolicyHistoryEntry[] {
  if (chain.length < 2) return [];
  const sorted = [...chain].sort((a, b) => a.list.version - b.list.version);
  const entries: PolicyHistoryEntry[] = [];
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1]!;
    const next = sorted[i]!;
    const diff = classifyPolicyChange(prev.list.policy, next.list.policy);
    if (!diff.changed) continue;
    const { signerDeviceIds, signerLabel } = formatPolicySigner(next.signer, options);
    entries.push({
      version: next.list.version,
      issuedAt: next.list.issuedAt,
      weakens: diff.weakens,
      direction: diff.weakens ? "looser" : "stricter",
      before: { ...prev.list.policy },
      after: { ...next.list.policy },
      changes: describePolicyChanges(prev.list.policy, next.list.policy),
      signerKind: next.signer.kind,
      signerDeviceIds,
      signerLabel,
    });
  }
  return entries.reverse();
}

/**
 * Format a policy-change timestamp (Unix ms) deterministically in UTC (`YYYY-MM-DD HH:MM UTC`)
 * so UI rendering and tests stay consistent across devices and timezones.
 */
export function formatPolicyTimestamp(issuedAt: number): string {
  if (!Number.isFinite(issuedAt)) return "";
  const d = new Date(issuedAt);
  if (Number.isNaN(d.getTime())) return "";
  return d.toISOString().slice(0, 16).replace("T", " ") + " UTC";
}
