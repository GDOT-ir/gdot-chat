import { AuthenticationType } from "expo-local-authentication";
import { beforeEach, describe, expect, it, vi } from "vitest";

const supportedTypesMock = vi.fn<() => Promise<AuthenticationType[]>>();

vi.mock("expo-local-authentication", () => ({
  AuthenticationType: {
    FINGERPRINT: 1,
    FACIAL_RECOGNITION: 2,
    IRIS: 3,
  },
  supportedAuthenticationTypesAsync: () => supportedTypesMock(),
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
}));

import {
  detectBiometricKind,
  getBiometricLabel,
  getBiometricLabelCapitalized,
  getDefaultBiometricKind,
  resolveBiometricKindFromTypes,
} from "@/lib/session/biometric-label";

describe("biometric-label", () => {
  beforeEach(() => {
    supportedTypesMock.mockReset();
  });

  it("defaults to Face ID on iOS, fingerprint on Android, and biometrics elsewhere", () => {
    expect(getDefaultBiometricKind("ios")).toBe("face_id");
    expect(getDefaultBiometricKind("android")).toBe("fingerprint");
    expect(getDefaultBiometricKind("web")).toBe("biometrics");
  });

  it("formats lowercase and capitalized labels cleanly", () => {
    expect(getBiometricLabel("face_id")).toBe("Face ID");
    expect(getBiometricLabelCapitalized("face_id")).toBe("Face ID");

    expect(getBiometricLabel("touch_id")).toBe("Touch ID");
    expect(getBiometricLabelCapitalized("touch_id")).toBe("Touch ID");

    expect(getBiometricLabel("fingerprint")).toBe("fingerprint");
    expect(getBiometricLabelCapitalized("fingerprint")).toBe("Fingerprint");

    expect(getBiometricLabel("biometrics")).toBe("biometrics");
    expect(getBiometricLabelCapitalized("biometrics")).toBe("Biometrics");
  });

  it("resolves iOS Face ID vs Touch ID from supportedAuthenticationTypesAsync", () => {
    expect(resolveBiometricKindFromTypes([AuthenticationType.FACIAL_RECOGNITION], "ios")).toBe("face_id");
    expect(resolveBiometricKindFromTypes([AuthenticationType.FINGERPRINT], "ios")).toBe("touch_id");
    expect(resolveBiometricKindFromTypes([], "ios")).toBe("face_id");
  });

  it("resolves Android fingerprint vs non-fingerprint biometrics", () => {
    expect(resolveBiometricKindFromTypes([AuthenticationType.FINGERPRINT], "android")).toBe("fingerprint");
    expect(resolveBiometricKindFromTypes([AuthenticationType.FACIAL_RECOGNITION], "android")).toBe("biometrics");
    expect(resolveBiometricKindFromTypes([], "android")).toBe("fingerprint");
  });

  it("detectBiometricKind uses LocalAuthentication and falls back on error", async () => {
    supportedTypesMock.mockResolvedValueOnce([AuthenticationType.FINGERPRINT]);
    expect(await detectBiometricKind("ios")).toBe("touch_id");

    supportedTypesMock.mockRejectedValueOnce(new Error("unavailable"));
    expect(await detectBiometricKind("ios")).toBe("face_id");
  });
});
