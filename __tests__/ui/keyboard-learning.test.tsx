import React from "react";
import { fireEvent, render } from "@testing-library/react-native";

import { KeyboardLearningCard } from "@/components/privacy/keyboard-learning-card";
import {
  isKeyboardLearningEnabled,
  KEYBOARD_LEARNING_TOGGLE_ID,
  useSettingsStore,
} from "@/stores/settings-store";

describe("KeyboardLearningCard", () => {
  beforeEach(() => {
    useSettingsStore.getState().resetTogglesToDefaults();
  });

  it("defaults to ON and toggles OFF/ON in settings store", async () => {
    const screen = await render(<KeyboardLearningCard />);
    const toggle = screen.getByTestId("privacy-keyboard-learning-toggle");
    expect(toggle.props.value).toBe(true);
    expect(isKeyboardLearningEnabled(useSettingsStore.getState().toggles)).toBe(true);

    await fireEvent(toggle, "valueChange", false);
    expect(useSettingsStore.getState().toggles[KEYBOARD_LEARNING_TOGGLE_ID]).toBe(false);
    expect(isKeyboardLearningEnabled(useSettingsStore.getState().toggles)).toBe(false);

    await fireEvent(toggle, "valueChange", true);
    expect(useSettingsStore.getState().toggles[KEYBOARD_LEARNING_TOGGLE_ID]).toBe(true);
  });
});
