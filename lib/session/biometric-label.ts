import * as LocalAuthentication from "expo-local-authentication";
import { useEffect, useState } from "react";
import { Platform } from "react-native";

export type BiometricKind = "face_id" | "touch_id" | "fingerprint" | "biometrics";

/**
 * Synchronous platform default so UI renders immediately without flicker:
 * iOS defaults to Face ID, Android defaults to fingerprint.
 */
export function getDefaultBiometricKind(os: string = Platform.OS): BiometricKind {
  if (os === "ios") return "face_id";
  if (os === "android") return "fingerprint";
  return "biometrics";
}

/**
 * Lowercase-friendly user-facing label (proper nouns like "Face ID" and "Touch ID" keep casing).
 */
export function getBiometricLabel(kind: BiometricKind): string {
  switch (kind) {
    case "face_id":
      return "Face ID";
    case "touch_id":
      return "Touch ID";
    case "fingerprint":
      return "fingerprint";
    default:
      return "biometrics";
  }
}

/** Sentence-initial / title-cased user-facing label. */
export function getBiometricLabelCapitalized(kind: BiometricKind): string {
  switch (kind) {
    case "face_id":
      return "Face ID";
    case "touch_id":
      return "Touch ID";
    case "fingerprint":
      return "Fingerprint";
    default:
      return "Biometrics";
  }
}

/**
 * Refine the biometric kind from Expo's supportedAuthenticationTypesAsync() result.
 */
export function resolveBiometricKindFromTypes(
  types: readonly LocalAuthentication.AuthenticationType[],
  os: string = Platform.OS,
): BiometricKind {
  const hasFace = types.includes(LocalAuthentication.AuthenticationType.FACIAL_RECOGNITION);
  const hasFingerprint = types.includes(LocalAuthentication.AuthenticationType.FINGERPRINT);
  const hasIris = types.includes(LocalAuthentication.AuthenticationType.IRIS);

  if (os === "ios") {
    if (hasFace) return "face_id";
    if (hasFingerprint) return "touch_id";
    return "face_id";
  }

  if (os === "android") {
    if (hasFingerprint) return "fingerprint";
    if (hasFace || hasIris) return "biometrics";
    return "fingerprint";
  }

  return "biometrics";
}

/**
 * Asynchronously detect the device's biometric modality, falling back safely to the platform default.
 */
export async function detectBiometricKind(os: string = Platform.OS): Promise<BiometricKind> {
  try {
    const types = await LocalAuthentication.supportedAuthenticationTypesAsync();
    return resolveBiometricKindFromTypes(types, os);
  } catch {
    return getDefaultBiometricKind(os);
  }
}

export type BiometricLabelInfo = {
  kind: BiometricKind;
  /** e.g. "Face ID", "Touch ID", "fingerprint", "biometrics" */
  label: string;
  /** e.g. "Face ID", "Touch ID", "Fingerprint", "Biometrics" */
  capitalized: string;
};

/**
 * React hook returning platform- and hardware-aware biometric labels with zero initial flicker.
 */
export function useBiometricLabel(): BiometricLabelInfo {
  const [kind, setKind] = useState<BiometricKind>(() => getDefaultBiometricKind());

  useEffect(() => {
    let active = true;
    void detectBiometricKind().then((detected) => {
      if (active) setKind(detected);
    });
    return () => {
      active = false;
    };
  }, []);

  return {
    kind,
    label: getBiometricLabel(kind),
    capitalized: getBiometricLabelCapitalized(kind),
  };
}
