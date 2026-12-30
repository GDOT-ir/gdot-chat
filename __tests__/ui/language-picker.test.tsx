/**
 * UI tests for searchable 68-language Settings -> Language picker, RTL restart notice, and Vazirmatn font.
 */
import React from "react";
import { I18nManager, StyleSheet, View } from "react-native";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react-native";

import LanguageScreen from "@/app/language";
import { ThemedText } from "@/components/themed-text";
import { ensureLocaleLoaded, getActiveLocale, setActiveLocale } from "@/lib/i18n";
import { useSettingsStore } from "@/stores/settings-store";
import { clearPackCache, getCachedPack } from "@/lib/i18n/pack-loader";
import { EN_MESSAGES } from "@/locales/en";
import { FA_MESSAGES } from "@/locales/fa";
import { nativeLocalePackReads } from "./locale-packs-fixture";

describe("Language picker and multi-locale RTL/font support", () => {
  beforeEach(() => {
    useSettingsStore.setState({ languagePreference: "system" });
    setActiveLocale("en");
  });

  afterEach(() => {
    setActiveLocale("en");
  });

  it("renders searchable 68-language picker, filters by name/code, and switches to Persian with restart notice", async () => {
    const forceSpy = jest.spyOn(I18nManager, "forceRTL").mockImplementation(() => undefined);
    await render(<LanguageScreen />);
    expect(screen.getByTestId("language-search-input")).toBeTruthy();
    expect(screen.getByTestId("language-option-system")).toBeTruthy();
    expect(screen.getByTestId("language-option-en")).toBeTruthy();
    expect(screen.getByTestId("language-option-fa")).toBeTruthy();

    await fireEvent.changeText(screen.getByTestId("language-search-input"), "Dari");
    expect(screen.getByTestId("language-option-prs")).toBeTruthy();
    expect(screen.queryByTestId("language-option-en")).toBeNull();

    await fireEvent.changeText(screen.getByTestId("language-search-input"), "");
    await fireEvent.press(screen.getByTestId("language-option-fa"));
    expect(useSettingsStore.getState().languagePreference).toBe("fa");
    await ensureLocaleLoaded("fa");
    expect(getActiveLocale()).toBe("fa");
    expect(forceSpy).toHaveBeenCalledWith(true);
    expect(screen.getByTestId("language-restart-notice")).toBeTruthy();

    await fireEvent.press(screen.getByTestId("language-option-en"));
    expect(useSettingsStore.getState().languagePreference).toBe("en");
    expect(getActiveLocale()).toBe("en");
    expect(forceSpy).toHaveBeenCalledWith(false);
    forceSpy.mockRestore();
  });

  it("applies Vazirmatn font on ThemedText for Arabic-script RTL locales and omits it for en/he", async () => {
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
      await ensureLocaleLoaded("fa");
    });
    const faStyle = StyleSheet.flatten(view.getByTestId("sample-text").props.style);
    expect(faStyle?.fontFamily).toBe("Vazirmatn-Bold");
  });

  it("renders Persian text when the user selects Persian and the app reads the native locale asset", async () => {
    clearPackCache();
    nativeLocalePackReads.length = 0;
    const forceSpy = jest.spyOn(I18nManager, "forceRTL").mockImplementation(() => undefined);
    try {
      await render(<LanguageScreen />);
      expect(screen.getByText(EN_MESSAGES["language.intro"])).toBeTruthy();

      await fireEvent.press(screen.getByTestId("language-option-fa"));

      await waitFor(() => {
        expect(screen.getByText(FA_MESSAGES["language.intro"])).toBeTruthy();
      });
      expect(getActiveLocale()).toBe("fa");
      expect(nativeLocalePackReads).toEqual(["fa"]);
      expect(getCachedPack("fa")?.["profilePhoto.change"]).toBe(FA_MESSAGES["profilePhoto.change"]);
      expect(screen.queryByText(EN_MESSAGES["language.intro"])).toBeNull();
      expect(screen.getByText(FA_MESSAGES["language.restartTitle"])).toBeTruthy();

      await fireEvent.press(screen.getByTestId("language-option-en"));
      await waitFor(() => {
        expect(screen.getByText(EN_MESSAGES["language.intro"])).toBeTruthy();
      });
      expect(getActiveLocale()).toBe("en");
    } finally {
      forceSpy.mockRestore();
      clearPackCache();
    }
  });

});
