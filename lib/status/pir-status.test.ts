import { describe, expect, test } from "vitest";
import {
  buildPaddedQueryPlan,
  PirStatusControllerState,
  roundLastActiveBucket,
} from "./pir-status-scheduler";
import {
  createFixedTestKeyProvider,
  DEFAULT_STATUS_VISIBILITY,
  FIXED_TEST_PROFILE_KEY_HEX,
} from "./pir-status-types";

describe("PIR status scheduler & privacy gates", () => {
  test("defaults to nobody and enforces reciprocal hiding", () => {
    expect(DEFAULT_STATUS_VISIBILITY).toBe("nobody");
    const state = new PirStatusControllerState();
    state.setFeatureEnabled(true);
    state.setScreenVisible(true);
    expect(state.canPollNow()).toBe(false);

    state.setVisibility("contacts");
    expect(state.canPollNow()).toBe(true);
    state.recordObservedStatus({
      contactId: "fixture-alice",
      online: true,
      lastActiveBucketUnixS: 1_767_300_250,
      fetchedAtMs: 1000,
    });
    expect(state.getLiveStatus("fixture-alice")?.online).toBe(true);
    expect(state.getRoundedLastActive("fixture-alice")).toBe(roundLastActiveBucket(1_767_300_250));

    // Switching back to nobody hides both live and last-active reciprocally
    state.setVisibility("nobody");
    expect(state.canPollNow()).toBe(false);
    expect(state.getLiveStatus("fixture-alice")).toBeNull();
    expect(state.getRoundedLastActive("fixture-alice")).toBeNull();
  });

  test("pads visible queries to fixed batch size with dummy slot indices", () => {
    let seq = 100;
    const plan = buildPaddedQueryPlan(
      [{ contactId: "fixture-bob", slotIndex: 42 }],
      2048,
      4,
      () => seq++,
    );
    expect(plan).toHaveLength(4);
    expect(plan[0]).toEqual({ slotIndex: 42, isDummy: false, contactId: "fixture-bob" });
    expect(plan.slice(1).every((p) => p.isDummy && p.contactId === null)).toBe(true);
  });

  test("clears live status on lock/background, hides over BLE, and wipes all on duress", () => {
    const state = new PirStatusControllerState();
    state.setFeatureEnabled(true);
    state.setVisibility("contacts");
    state.setScreenVisible(true);
    state.recordObservedStatus({
      contactId: "fixture-carol",
      online: true,
      lastActiveBucketUnixS: 1_767_300_599,
      fetchedAtMs: 2000,
    });

    // Background / lock clears RAM live status, keeps rounded last-active
    state.setScreenVisible(false);
    expect(state.getLiveStatus("fixture-carol")).toBeNull();
    expect(state.getRoundedLastActive("fixture-carol")).toBe(1_767_300_300);

    // BLE-only disables polling cleanly
    state.setScreenVisible(true);
    state.setBluetoothOnly(true);
    expect(state.canPollNow()).toBe(false);

    // Duress wipe clears everything
    state.wipeAllOnDuress();
    expect(state.getRoundedLastActive("fixture-carol")).toBeNull();
  });

  test("fixed test key provider isolates contact targets until profile photo key lands", () => {
    const provider = createFixedTestKeyProvider({ "fixture-dave": 77 });
    expect(provider.getOwnProfileKeyHex()).toBe(FIXED_TEST_PROFILE_KEY_HEX);
    expect(provider.getContactTarget("fixture-dave")).toEqual({
      contactId: "fixture-dave",
      slotIndex: 77,
      profileKeyHex: FIXED_TEST_PROFILE_KEY_HEX,
    });
    expect(provider.getContactTarget("unknown")).toBeNull();
  });
});
