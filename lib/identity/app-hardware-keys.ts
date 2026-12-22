/** The app's HardwareKeys: native module when linked, software keys in SecureStore otherwise. */
import * as SecureStore from "expo-secure-store";
import nativeModule from "gdot-hardware-keys";

import { HardwareKeys } from "./hardware-keys";
import { ScreenCapture } from "./screen-capture";
import { NativeKeyBackend } from "./native-key-backend";
import { SoftwareKeyBackend, type SecretStorage } from "./software-keys";

const OPTS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

export const secureStoreSecretStorage: SecretStorage = {
  getItem: (k) => SecureStore.getItemAsync(k, OPTS),
  setItem: (k, v) => SecureStore.setItemAsync(k, v, OPTS),
  deleteItem: (k) => SecureStore.deleteItemAsync(k, OPTS),
};

export const appHardwareKeys = new HardwareKeys({
  native: nativeModule ? new NativeKeyBackend(nativeModule) : null,
  software: new SoftwareKeyBackend(secureStoreSecretStorage),
  // Decision (2026-12-05): TEE allowed; software allowed as a last resort, flagged in the list.
  minLevel: "SOFTWARE",
});

/** The shared FLAG_SECURE owner (recovery screens, "Block screenshots", app-switcher cover). */
export const screenCapture = new ScreenCapture(async (blocked) => nativeModule?.setScreenCaptureBlocked(blocked));

/** Screen-capture protection for secret screens (Android FLAG_SECURE; iOS secure layer + recording overlay). */
export function setScreenCaptureBlocked(blocked: boolean): Promise<void> {
  return screenCapture.set({ forced: blocked });
}
