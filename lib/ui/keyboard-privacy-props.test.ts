import { describe, expect, it } from "vitest";

import {
  ENABLED_KEYBOARD_LEARNING_PROPS,
  keyboardPrivacyProps,
  PRIVATE_TEXT_INPUT_PROPS,
} from "@/lib/ui/keyboard-privacy-props";
import {
  isKeyboardLearningEnabled,
  KEYBOARD_LEARNING_TOGGLE_ID,
} from "@/stores/settings-store";

describe("keyboardPrivacyProps", () => {
  it("defaults keyboard learning to ON when toggle is absent or true", () => {
    expect(isKeyboardLearningEnabled({})).toBe(true);
    expect(isKeyboardLearningEnabled({ [KEYBOARD_LEARNING_TOGGLE_ID]: true })).toBe(true);
    expect(isKeyboardLearningEnabled({ [KEYBOARD_LEARNING_TOGGLE_ID]: false })).toBe(false);
  });

  it("disables autocorrect, spellcheck, autofill, and textContentType when OFF", () => {
    const props = keyboardPrivacyProps(false);
    expect(props).toEqual(PRIVATE_TEXT_INPUT_PROPS);
    expect(props.autoCorrect).toBe(false);
    expect(props.spellCheck).toBe(false);
    expect(props.autoComplete).toBe("off");
    expect(props.importantForAutofill).toBe("no");
    expect(props.textContentType).toBe("none");
  });

  it("enables autocorrect and spellcheck when ON", () => {
    const props = keyboardPrivacyProps(true);
    expect(props).toEqual(ENABLED_KEYBOARD_LEARNING_PROPS);
    expect(props.autoCorrect).toBe(true);
    expect(props.spellCheck).toBe(true);
    expect(props.importantForAutofill).toBe("auto");
  });
});
