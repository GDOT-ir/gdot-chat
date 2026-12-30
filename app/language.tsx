/**
 * Settings -> Language: searchable picker for System default + all 68 languages.
 * Loads compressed locale packs lazily, synchronizes I18nManager RTL direction,
 * and shows a plain restart notice when layout direction changes.
 */
import React, { useMemo, useState } from "react";
import { FlashList } from "@shopify/flash-list";
import { StyleSheet, TextInput, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import type { AppColorScheme } from "@/constants/theme";
import {
  ensureLocaleLoaded,
  LOCALE_META_LIST,
  resolveLocale,
  syncRtlDirection,
  useI18n,
  type LanguagePreference,
} from "@/lib/i18n";
import { useSettingsStore } from "@/stores/settings-store";
import { useColors } from "@/stores/theme-store";

type LanguageRow = {
  id: LanguagePreference;
  nativeName: string;
  subtitle: string;
  searchKey: string;
};

export default function LanguageScreen() {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const { t } = useI18n();
  const preference = useSettingsStore((s) => s.languagePreference);
  const setPreference = useSettingsStore((s) => s.setLanguagePreference);
  const [query, setQuery] = useState("");
  const [restartNeeded, setRestartNeeded] = useState(false);

  const allRows = useMemo<LanguageRow[]>(() => {
    const systemRow: LanguageRow = {
      id: "system",
      nativeName: t("language.system"),
      subtitle: t("language.systemSub"),
      searchKey: ("system " + t("language.system") + " " + t("language.systemSub")).toLowerCase(),
    };
    const localeRows: LanguageRow[] = LOCALE_META_LIST.map((meta) => ({
      id: meta.code,
      nativeName: meta.nativeName,
      subtitle: meta.englishName,
      searchKey: `${meta.code} ${meta.nativeName} ${meta.englishName}`.toLowerCase(),
    }));
    return [systemRow, ...localeRows];
  }, [t]);

  const filteredRows = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return allRows;
    return allRows.filter((row) => row.searchKey.includes(q));
  }, [allRows, query]);

  const onSelect = (next: LanguagePreference) => {
    setPreference(next);
    const resolved = resolveLocale(next);
    const { needsRestart } = syncRtlDirection(resolved);
    setRestartNeeded(needsRestart);
    void ensureLocaleLoaded(resolved);
  };

  return (
    <View style={styles.screen} testID="language-screen">
      <View style={styles.header}>
        <ThemedText style={styles.sub}>{t("language.intro")}</ThemedText>
        <TextInput
          testID="language-search-input"
          value={query}
          onChangeText={setQuery}
          placeholder={t("chats.searchPlaceholder")}
          placeholderTextColor={colors.textMuted}
          style={styles.searchInput}
          autoCapitalize="none"
          autoCorrect={false}
          clearButtonMode="while-editing"
        />
        {restartNeeded ? (
          <View style={styles.notice} testID="language-restart-notice">
            <ThemedText type="defaultSemiBold">{t("language.restartTitle")}</ThemedText>
            <ThemedText style={styles.sub}>{t("language.restartBody")}</ThemedText>
          </View>
        ) : null}
      </View>

      <FlashList
        extraData={preference}
        ItemSeparatorComponent={LanguageRowSeparator}
        data={filteredRows}
        keyExtractor={(item) => item.id}
        contentContainerStyle={styles.list}
        keyboardShouldPersistTaps="handled"
        renderItem={({ item }) => {
          const selected = item.id === preference;
          return (
            <ScalePressable
              testID={"language-option-" + item.id}
              accessibilityRole="radio"
              accessibilityState={{ selected }}
              accessibilityLabel={item.nativeName}
              onPress={() => onSelect(item.id)}
              style={[styles.option, selected && styles.optionSelected]}
              contentStyle={styles.optionContent}
            >
              <View style={styles.optionText}>
                <ThemedText type="defaultSemiBold">{item.nativeName}</ThemedText>
                <ThemedText style={styles.sub}>{item.subtitle}</ThemedText>
              </View>
              <View style={[styles.radio, selected && styles.radioSelected]}>
                {selected ? <View style={styles.radioDot} /> : null}
              </View>
            </ScalePressable>
          );
        }}
      />
    </View>
  );
}

function LanguageRowSeparator() {
  return <View style={{ height: 10 }} />;
}

const createStyles = (colors: AppColorScheme) =>
  StyleSheet.create({
    screen: { flex: 1 },
    header: { paddingHorizontal: 20, paddingTop: 16, paddingBottom: 10, gap: 12 },
    sub: { color: colors.textMuted },
    searchInput: {
      borderRadius: 12,
      borderWidth: 1,
      borderColor: colors.inputBorder,
      backgroundColor: colors.surfaceElevated,
      color: colors.text,
      paddingHorizontal: 14,
      paddingVertical: 10,
      fontSize: 15,
    },
    list: { paddingHorizontal: 20, paddingBottom: 28 },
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
    optionText: { flex: 1, gap: 2 },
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
    notice: {
      borderRadius: 12,
      borderWidth: 1,
      borderColor: colors.infoBorder,
      backgroundColor: colors.infoSurface,
      padding: 14,
      gap: 4,
    },
  });
