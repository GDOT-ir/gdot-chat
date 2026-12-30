/**
 * UI tests for Settings -> Language picker, RTL restart notice, and Vazirmatn font on ThemedText.
 */
import React from "react";
import { I18nManager, StyleSheet, View } from "react-native";
import { act, fireEvent, render, screen } from "@testing-library/react-native";

import LanguageScreen from "@/app/language";
import { ThemedText } from "@/components/themed-text";
import { getActiveLocale, setActiveLocale } from "@/lib/i18n";
import { useSettingsStore } from "@/stores/settings-store";

describe("Language picker and Persian RTL/font support", () => {
  beforeEach(() => {
    useSettingsStore.setState({ languagePreference: "system" });
    setActiveLocale("en");
  });

  afterEach(() => {
    setActiveLocale("en");
  });

  it("renders System, English, and Persian options and persists selection", async () => {
    const forceSpy = jest.spyOn(I18nManager, "forceRTL").mockImplementation(() => undefined);
    await render(<LanguageScreen />);
    expect(screen.getByTestId("language-option-system")).toBeTruthy();
    expect(screen.getByTestId("language-option-en")).toBeTruthy();
    expect(screen.getByTestId("language-option-fa")).toBeTruthy();

    await fireEvent.press(screen.getByTestId("language-option-fa"));
    expect(useSettingsStore.getState().languagePreference).toBe("fa");
    expect(getActiveLocale()).toBe("fa");
    expect(forceSpy).toHaveBeenCalledWith(true);
    expect(screen.getByTestId("language-restart-notice")).toBeTruthy();

    await fireEvent.press(screen.getByTestId("language-option-en"));
    expect(useSettingsStore.getState().languagePreference).toBe("en");
    expect(getActiveLocale()).toBe("en");
    expect(forceSpy).toHaveBeenCalledWith(false);
    forceSpy.mockRestore();
  });

  it("applies Vazirmatn font family on ThemedText when locale is fa and omits it for en", async () => {
    setActiveLocale("en");
    const view = await render(
      <View>
        <ThemedText testID="sample-text" type="defaultSemiBold">
          Hello
        </ThemedText>
      </View>,
    );
    const enStyle = StyleSheet.flatten(view.getByTestId("sample-text").props.style);
    expect(enStyle?.fontFamily).toBeUndefined();

    await act(async () => {
      setActiveLocale("fa");
    });
    const faStyle = StyleSheet.flatten(view.getByTestId("sample-text").props.style);
    expect(faStyle?.fontFamily).toBe("Vazirmatn-Bold");
  });
});
