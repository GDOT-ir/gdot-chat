import { signTestBytes } from "@/lib/test/sign-test-helper";
/**
 * P2-14 unit tests: pure policy-history extraction from verified signed device-list chains.
 */
import { describe, expect, it } from "vitest";

import { describePolicyChanges, extractPolicyHistory, formatPolicyTimestamp } from "@/lib/identity/policy-history";
import { DEFAULT_POLICY, type DevicePolicy, type ListSigner, type SignedDeviceList } from "@/lib/identity/types";

function makeSigned(
  version: number,
  policy: DevicePolicy,
  signer: ListSigner,
  issuedAt: number,
): SignedDeviceList {
  return {
    body: new Uint8Array(0),
    list: {
      accountId: "00000000-0000-4000-8000-000000000001",
      version,
      prevHash: new Uint8Array(32),
      issuedAt,
      mikPublic: new Uint8Array(32),
      uskPublic: new Uint8Array(32),
      uskCertSig: signTestBytes("policy-usk", new Uint8Array([1])),
      policy,
      devices: [],
      removed: [],
    },
    signer,
    sigs: [signTestBytes("policy-list", new Uint8Array([2]))],
  };
}

describe("extractPolicyHistory (P2-14)", () => {
  const devA = "11111111-1111-4111-8111-111111111111";
  const devB = "22222222-2222-4222-8222-222222222222";
  const devC = "abcdef12-3456-4789-8abc-def012345678";
  const t1 = Date.UTC(2026, 11, 1, 10, 0);
  const t2 = Date.UTC(2026, 11, 2, 12, 30);
  const t3 = Date.UTC(2026, 11, 3, 15, 45);
  const t4 = Date.UTC(2026, 11, 4, 18, 0);

  it("returns empty for empty or genesis-only chains", () => {
    expect(extractPolicyHistory([])).toEqual([]);
    const v1 = makeSigned(1, DEFAULT_POLICY, { kind: "MIK" }, t1);
    expect(extractPolicyHistory([v1])).toEqual([]);
  });

  it("skips versions where policy did not change (e.g. plain device additions)", () => {
    const v1 = makeSigned(1, DEFAULT_POLICY, { kind: "MIK" }, t1);
    const v2 = makeSigned(2, DEFAULT_POLICY, { kind: "DSK", deviceId: devA }, t2);
    expect(extractPolicyHistory([v1, v2])).toEqual([]);
  });

  it("extracts tightening by DSK with resolved device name and fallback labels", () => {
    const v1 = makeSigned(1, DEFAULT_POLICY, { kind: "MIK" }, t1);
    const stricter: DevicePolicy = { pendingWindowHours: 72, addMode: "cosign", removeByDevices: "off" };
    const v2 = makeSigned(2, stricter, { kind: "DSK", deviceId: devA }, t2);

    const named = extractPolicyHistory([v1, v2], { deviceNames: new Map([[devA, "My iPhone"]]), thisDeviceId: devA });
    expect(named).toHaveLength(1);
    expect(named[0]).toEqual({
      version: 2,
      issuedAt: t2,
      weakens: false,
      direction: "stricter",
      before: DEFAULT_POLICY,
      after: stricter,
      changes: ["Waiting time: 48 h → 72 h", "New devices: waiting time → two devices"],
      signerKind: "DSK",
      signerDeviceIds: [devA],
      signerLabel: "My iPhone",
    });

    // Unnamed current device falls back to 'This device'.
    const thisFallback = extractPolicyHistory([v1, v2], { deviceNames: new Map([[devA, null]]), thisDeviceId: devA });
    expect(thisFallback[0]!.signerLabel).toBe("This device");

    // Unnamed other device falls back to short ID.
    const v2Other = makeSigned(2, stricter, { kind: "DSK", deviceId: devC }, t2);
    const shortFallback = extractPolicyHistory([v1, v2Other], { deviceNames: new Map(), thisDeviceId: devA });
    expect(shortFallback[0]!.signerLabel).toBe("Device abcdef12");
  });

  it("extracts loosening and multi-field changes by MIK, handles unordered input, and returns newest first", () => {
    const v1 = makeSigned(1, DEFAULT_POLICY, { kind: "MIK" }, t1);
    const p2: DevicePolicy = { pendingWindowHours: 120, addMode: "cosign", removeByDevices: "off" };
    const v2 = makeSigned(2, p2, { kind: "DSK", deviceId: devA }, t2);
    const v3NoChange = makeSigned(3, p2, { kind: "DSK", deviceId: devA }, t3);
    const p4: DevicePolicy = { pendingWindowHours: 168, addMode: "pending", removeByDevices: "cosign" };
    const v4 = makeSigned(4, p4, { kind: "MIK" }, t4);

    // Pass chain out of order.
    const history = extractPolicyHistory([v4, v2, v1, v3NoChange], {
      deviceNames: new Map([[devA, "Laptop"]]),
    });
    expect(history.map((e) => e.version)).toEqual([4, 2]);

    // Entry 0 (v4): mixed stricter (120->168) and looser (cosign->pending, off->cosign) -> looser wins.
    expect(history[0]).toMatchObject({
      version: 4,
      issuedAt: t4,
      weakens: true,
      direction: "looser",
      signerKind: "MIK",
      signerDeviceIds: [],
      signerLabel: "Recovery code",
      changes: [
        "Waiting time: 120 h → 168 h",
        "New devices: two devices → waiting time",
        "Two-device removal: off → on",
      ],
    });

    // Entry 1 (v2): stricter by DSK.
    expect(history[1]).toMatchObject({
      version: 2,
      weakens: false,
      direction: "stricter",
      signerLabel: "Laptop",
    });
  });

  it("omits device names in contact mode (when deviceNames option is not provided)", () => {
    const v1 = makeSigned(1, DEFAULT_POLICY, { kind: "MIK" }, t1);
    const p2: DevicePolicy = { ...DEFAULT_POLICY, pendingWindowHours: 72 };
    const v2 = makeSigned(2, p2, { kind: "DSK", deviceId: devA }, t2);
    const p3: DevicePolicy = { ...p2, addMode: "cosign" };
    const v3 = makeSigned(3, p3, { kind: "DSK2", deviceIdA: devA, deviceIdB: devB }, t3);
    const v4 = makeSigned(4, DEFAULT_POLICY, { kind: "MIK" }, t4);

    const history = extractPolicyHistory([v1, v2, v3, v4]);
    expect(history.map((e) => [e.version, e.signerKind, e.signerLabel])).toEqual([
      [4, "MIK", "Recovery code"],
      [3, "DSK2", "Two devices"],
      [2, "DSK", "Device"],
    ]);
  });

  it("formats timestamps deterministically in UTC and guards invalid values", () => {
    expect(formatPolicyTimestamp(Date.UTC(2026, 11, 22, 16, 45))).toBe("2026-12-22 16:45 UTC");
    expect(formatPolicyTimestamp(Number.NaN)).toBe("");
    expect(formatPolicyTimestamp(Number.POSITIVE_INFINITY)).toBe("");
  });

  it("describes individual policy changes cleanly", () => {
    expect(describePolicyChanges(DEFAULT_POLICY, DEFAULT_POLICY)).toEqual([]);
    expect(
      describePolicyChanges({ pendingWindowHours: 48, addMode: "pending", removeByDevices: "cosign" }, DEFAULT_POLICY),
    ).toEqual(["Two-device removal: on → off"]);
  });
});
