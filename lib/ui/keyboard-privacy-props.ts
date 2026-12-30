import type { TextInputProps } from "react-native";

import { isKeyboardLearningEnabled, useSettingsStore } from "@/stores/settings-store";

export type KeyboardPrivacyTextInputProps = Pick<
  TextInputProps,
  "autoCorrect" | "spellCheck" | "autoComplete" | "importantForAutofill" | "textContentType"
>;

/**
 * Always-off keyboard privacy props: disables autocorrect, spellcheck, autofill,
 * and (via ReactEditText patch on Android) IME_FLAG_NO_PERSONALIZED_LEARNING.
 */
export const PRIVATE_TEXT_INPUT_PROPS: Readonly<KeyboardPrivacyTextInputProps> = Object.freeze({
  autoCorrect: false,
  spellCheck: false,
  autoComplete: "off",
  importantForAutofill: "no",
  textContentType: "none",
});

/**
 * Enabled keyboard learning props: explicitly restores autocorrect/spellcheck when the
 * user leaves "Keyboard learning" ON (the default).
 */
export const ENABLED_KEYBOARD_LEARNING_PROPS: Readonly<KeyboardPrivacyTextInputProps> = Object.freeze({
  autoCorrect: true,
  spellCheck: true,
  importantForAutofill: "auto",
});

/** Returns TextInput props matching the user's "Keyboard learning" setting. */
export function keyboardPrivacyProps(
  keyboardLearningEnabled: boolean,
): Readonly<KeyboardPrivacyTextInputProps> {
  return keyboardLearningEnabled ? ENABLED_KEYBOARD_LEARNING_PROPS : PRIVATE_TEXT_INPUT_PROPS;
}

/** React hook returning keyboard privacy TextInput props for sensitive non-PIN text inputs. */
export function useKeyboardPrivacyProps(): Readonly<KeyboardPrivacyTextInputProps> {
  const enabled = useSettingsStore((s) => isKeyboardLearningEnabled(s.toggles));
  return keyboardPrivacyProps(enabled);
}
