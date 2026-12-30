/**
 * Settings -> Calendar & digits: choose Gregorian or local calendar and 0–9 or local digits
 * for any language (including Persian, Arabic, Nepali, Thai, Ethiopian, Hebrew, Japanese, Traditional Chinese).
 */
import React, { useMemo } from "react";
import { ScrollView, StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import type { AppColorScheme } from "@/constants/theme";
import {
  useI18n,
  type CalendarPreference,
  type DigitsPreference,
} from "@/lib/i18n";
import { formatDateTime, formatNumber } from "@/lib/i18n/format";
import {
  CALENDAR_DISPLAY_NAMES,
  digitSampleForSystem,
  getLocaleConventions,
  localeHasLocalCalendar,
  localeHasLocalDigits,
} from "@/lib/i18n/locale-conventions";
import { useSettingsStore } from "@/stores/settings-store";
import { useColors } from "@/stores/theme-store";

type OptionItem<T extends string> = {
  id: T;
  label: string;
};

const PREVIEW_SAMPLE_MS = Date.UTC(2026, 11, 30, 14, 30);

export default function CalendarDigitsScreen() {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const { t, locale } = useI18n();
  const calendarPref = useSettingsStore((s) => s.calendarPreference);
  const digitsPref = useSettingsStore((s) => s.digitsPreference);
  const setCalendarPref = useSettingsStore((s) => s.setCalendarPreference);
  const setDigitsPref = useSettingsStore((s) => s.setDigitsPreference);

  const conv = getLocaleConventions(locale);
  const hasLocalCal = localeHasLocalCalendar(locale);
  const hasLocalDigits = localeHasLocalDigits(locale);

  const calendarOptions = useMemo<OptionItem<CalendarPreference>[]>(() => {
    const items: OptionItem<CalendarPreference>[] = [
      { id: "default", label: t("calendarDigits.calendarDefault") },
      { id: "gregorian", label: t("calendarDigits.calendarGregorian") },
    ];
    if (hasLocalCal) {
      const calName = CALENDAR_DISPLAY_NAMES[conv.localCalendar];
      items.push({
        id: "local",
        label: t("calendarDigits.calendarLocal", { name: calName }),
      });
    } else {
      items.push({
        id: "local",
        label: t("calendarDigits.calendarLocalGeneric"),
      });
    }
    return items;
  }, [conv.localCalendar, hasLocalCal, t]);

  const digitOptions = useMemo<OptionItem<DigitsPreference>[]>(() => {
    const items: OptionItem<DigitsPreference>[] = [
      { id: "default", label: t("calendarDigits.digitsDefault") },
      { id: "latin", label: t("calendarDigits.digitsLatin") },
    ];
    if (hasLocalDigits) {
      items.push({
        id: "local",
        label: t("calendarDigits.digitsLocal", { sample: digitSampleForSystem(conv.localDigits) }),
      });
    }
    return items;
  }, [conv.localDigits, hasLocalDigits, t]);

  const previewDate = formatDateTime(PREVIEW_SAMPLE_MS, locale, {
    calendar: calendarPref,
    digits: digitsPref,
  });
  const previewNumber = formatNumber(1234567.89, locale, { digits: digitsPref });

  return (
    <ScrollView
      style={styles.screen}
      contentContainerStyle={styles.content}
      testID="calendar-digits-screen"
    >
      <ThemedText style={styles.sub}>{t("calendarDigits.intro")}</ThemedText>

      <View style={styles.previewCard} testID="calendar-digits-preview">
        <ThemedText style={styles.previewLabel}>{t("calendarDigits.previewLabel")}</ThemedText>
        <ThemedText type="defaultSemiBold" testID="calendar-digits-preview-date">
          {previewDate}
        </ThemedText>
        <ThemedText style={styles.sub} testID="calendar-digits-preview-number">
          {previewNumber}
        </ThemedText>
      </View>

      <View style={styles.section}>
        <ThemedText type="defaultSemiBold">{t("calendarDigits.calendarSection")}</ThemedText>
        {calendarOptions.map((item) => {
          const selected = item.id === calendarPref;
          return (
            <ScalePressable
              key={item.id}
              testID={"calendar-option-" + item.id}
              accessibilityRole="radio"
              accessibilityState={{ selected }}
              accessibilityLabel={item.label}
              onPress={() => setCalendarPref(item.id)}
              style={[styles.option, selected && styles.optionSelected]}
              contentStyle={styles.optionContent}
            >
              <ThemedText style={styles.optionLabel}>{item.label}</ThemedText>
              <View style={[styles.radio, selected && styles.radioSelected]}>
                {selected ? <View style={styles.radioDot} /> : null}
              </View>
            </ScalePressable>
          );
        })}
      </View>

      <View style={styles.section}>
        <ThemedText type="defaultSemiBold">{t("calendarDigits.digitsSection")}</ThemedText>
        {digitOptions.map((item) => {
          const selected = item.id === digitsPref;
          return (
            <ScalePressable
              key={item.id}
              testID={"digits-option-" + item.id}
              accessibilityRole="radio"
              accessibilityState={{ selected }}
              accessibilityLabel={item.label}
              onPress={() => setDigitsPref(item.id)}
              style={[styles.option, selected && styles.optionSelected]}
              contentStyle={styles.optionContent}
            >
              <ThemedText style={styles.optionLabel}>{item.label}</ThemedText>
              <View style={[styles.radio, selected && styles.radioSelected]}>
                {selected ? <View style={styles.radioDot} /> : null}
              </View>
            </ScalePressable>
          );
        })}
      </View>
    </ScrollView>
  );
}

const createStyles = (colors: AppColorScheme) =>
  StyleSheet.create({
    screen: { flex: 1 },
    content: { paddingHorizontal: 20, paddingTop: 16, paddingBottom: 32, gap: 18 },
    sub: { color: colors.textMuted },
    previewCard: {
      borderRadius: 14,
      borderWidth: 1,
      borderColor: colors.surfaceBorder,
      backgroundColor: colors.surfaceElevated,
      padding: 16,
      gap: 6,
    },
    previewLabel: { fontSize: 12, color: colors.textMuted, textTransform: "uppercase" },
    section: { gap: 10 },
    option: {
      borderRadius: 14,
      borderWidth: 1,
      borderColor: colors.surfaceBorder,
      backgroundColor: colors.surfaceElevated,
    },
    optionContent: {
      flexDirection: "row",
      alignItems: "center",
      gap: 12,
      padding: 14,
    },
    optionSelected: { borderColor: colors.tint, borderWidth: 2 },
    optionLabel: { flex: 1 },
    radio: {
      width: 22,
      height: 22,
      borderRadius: 11,
      borderWidth: 2,
      borderColor: colors.textMuted,
      alignItems: "center",
      justifyContent: "center",
    },
    radioSelected: { borderColor: colors.tint },
    radioDot: { width: 10, height: 10, borderRadius: 5, backgroundColor: colors.tint },
  });
