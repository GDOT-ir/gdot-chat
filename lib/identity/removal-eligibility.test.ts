/**
 * P2-12: pure pre-check for "remove with two devices" shared by startRemovalCosign and the Devices
 * screen. Every test builds its own fresh device ids.
 */
import { describe, expect, it } from "vitest";

import { removalByDevicesEligibility, type RemovalEligibilityDevice } from "@/lib/identity/device-list";

const id = () => crypto.randomUUID();
const ON = { removeByDevices: "cosign" as const };
const OFF = { removeByDevices: "off" as const };
const active = (o: Partial<RemovalEligibilityDevice> = {}): RemovalEligibilityDevice => ({ deviceId: id(), state: "ACTIVE", endorserDeviceId: null, ...o });

describe("removalByDevicesEligibility", () => {
  it("eligible with 3 active devices and a non-endorser target; cosigners exclude me and the target", () => {
    const me = active(); const target = active(); const third = active({ endorserDeviceId: me.deviceId });
    const r = removalByDevicesEligibility({ policy: ON, devices: [me, target, third], ownDeviceId: me.deviceId, targetDeviceId: target.deviceId });
    expect(r).toEqual({ ok: true, cosigners: [third.deviceId] });
  });

  it("NEED_THIRD_DEVICE with only 2 active devices", () => {
    const me = active(); const target = active();
    expect(removalByDevicesEligibility({ policy: ON, devices: [me, target], ownDeviceId: me.deviceId, targetDeviceId: target.deviceId })).toEqual({ ok: false, reason: "NEED_THIRD_DEVICE" });
  });

  it("NEED_THIRD_DEVICE when the 3rd device is still pending or was revoked (not listed)", () => {
    const me = active(); const target = active(); const pending = active({ state: "PENDING" });
    expect(removalByDevicesEligibility({ policy: ON, devices: [me, target, pending], ownDeviceId: me.deviceId, targetDeviceId: target.deviceId })).toEqual({ ok: false, reason: "NEED_THIRD_DEVICE" });
    // a revoked device is simply gone from the list
    expect(removalByDevicesEligibility({ policy: ON, devices: [me, target], ownDeviceId: me.deviceId, targetDeviceId: target.deviceId })).toMatchObject({ reason: "NEED_THIRD_DEVICE" });
  });

  it("ENDORSED_OTHERS when the target approved another listed device, and eligible again once that one is revoked", () => {
    const me = active(); const target = active(); const child = active({ endorserDeviceId: target.deviceId }); const fourth = active();
    expect(removalByDevicesEligibility({ policy: ON, devices: [me, target, child, fourth], ownDeviceId: me.deviceId, targetDeviceId: target.deviceId })).toEqual({ ok: false, reason: "ENDORSED_OTHERS" });
    expect(removalByDevicesEligibility({ policy: ON, devices: [me, target, fourth], ownDeviceId: me.deviceId, targetDeviceId: target.deviceId })).toEqual({ ok: true, cosigners: [fourth.deviceId] });
  });

  it("ENDORSED_OTHERS also counts a still-pending child (it is still listed)", () => {
    const me = active(); const target = active(); const child = active({ state: "PENDING", endorserDeviceId: target.deviceId }); const third = active();
    expect(removalByDevicesEligibility({ policy: ON, devices: [me, target, child, third], ownDeviceId: me.deviceId, targetDeviceId: target.deviceId })).toMatchObject({ reason: "ENDORSED_OTHERS" });
  });

  it("existing guards: POLICY_OFF, SELF, NOT_IN_LIST, NOT_ACTIVE", () => {
    const me = active(); const target = active(); const third = active(); const pending = active({ state: "PENDING" });
    const devices = [me, target, third, pending];
    expect(removalByDevicesEligibility({ policy: OFF, devices, ownDeviceId: me.deviceId, targetDeviceId: target.deviceId })).toEqual({ ok: false, reason: "POLICY_OFF" });
    expect(removalByDevicesEligibility({ policy: ON, devices, ownDeviceId: me.deviceId, targetDeviceId: me.deviceId })).toEqual({ ok: false, reason: "SELF" });
    expect(removalByDevicesEligibility({ policy: ON, devices, ownDeviceId: me.deviceId, targetDeviceId: id() })).toEqual({ ok: false, reason: "NOT_IN_LIST" });
    expect(removalByDevicesEligibility({ policy: ON, devices, ownDeviceId: me.deviceId, targetDeviceId: pending.deviceId })).toEqual({ ok: false, reason: "NOT_ACTIVE" });
  });

  it("compares ids case-insensitively", () => {
    const me = active(); const target = active(); const third = active();
    const r = removalByDevicesEligibility({ policy: ON, devices: [me, target, third], ownDeviceId: me.deviceId.toUpperCase(), targetDeviceId: target.deviceId.toUpperCase() });
    expect(r).toEqual({ ok: true, cosigners: [third.deviceId] });
  });
});
