import { beforeEach, describe, expect, it, vi } from "vitest";

import { defaultDeviceName, formatCountdown } from "@/lib/identity/device-name";

const device = vi.hoisted(() => ({ modelName: null as string | null, deviceName: null as string | null }));
vi.mock("expo-device", () => device);

describe("defaultDeviceName (round 4 decision 3: the phone model)", () => {
  beforeEach(() => {
    device.modelName = null;
    device.deviceName = null;
  });

  it("prefers the model name, then the device name, then a fallback", () => {
    const model = `Model ${crypto.randomUUID().slice(0, 6)}`;
    device.modelName = model;
    device.deviceName = "Someone's phone";
    expect(defaultDeviceName()).toBe(model);
    device.modelName = "  ";
    expect(defaultDeviceName()).toBe("Someone's phone");
    device.deviceName = null;
    expect(defaultDeviceName()).toBe("Mobile");
  });

  it("caps the length at 40 characters", () => {
    device.modelName = "x".repeat(100);
    expect(defaultDeviceName().length).toBeLessThanOrEqual(40);
  });
});

describe("formatCountdown", () => {
  it.each([
    [0, "0 min"],
    [59_000, "1 min"],
    [3 * 60_000, "3 min"],
    [(5 * 60 + 12) * 60_000, "5 h 12 min"],
    [47 * 3600_000 + 59 * 60_000, "1 d 23 h"],
    [-5000, "0 min"],
  ])("%d ms → %s", (ms, text) => {
    const now = Date.now();
    expect(formatCountdown(now + ms, now)).toBe(text);
  });
});
