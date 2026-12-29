import { useColors } from "@/stores/theme-store";
import type { ReactNode } from 'react';
import { StyleSheet, View } from 'react-native';

import { SettingsRow } from '@/components/settings-row';
import { ThemedText } from '@/components/themed-text';
import type { SettingsItem, SettingsSection as SettingsSectionType } from '@/constants/profile-data';

type ToggleHandler = (id: string, enabled: boolean) => void;

type SettingsSectionProps = {
  section: SettingsSectionType;
  onToggle?: ToggleHandler;
  children?: ReactNode;
};

type SettingsRowsProps = {
  items: SettingsItem[];
  onToggle?: ToggleHandler;
};

export function SettingsRows({ items, onToggle }: SettingsRowsProps) {
  const colors = useColors();

  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: colors.surfaceElevated,
          borderColor: colors.surfaceBorder,
        },
      ]}>
      {items.map((item, index) => (
        <SettingsRow
          key={item.id}
          item={item}
          isLast={index === items.length - 1}
          onToggle={onToggle}
        />
      ))}
    </View>
  );
}

export function SettingsSection({ section, onToggle, children }: SettingsSectionProps) {
  const colors = useColors();

  return (
    <View testID={'settings-category-' + section.id} style={styles.wrapper}>
      <ThemedText
        type="defaultSemiBold"
        accessibilityRole="header"
        testID={'settings-category-heading-' + section.id}
        style={[styles.heading, { color: colors.textSecondary }]}>
        {section.title}
      </ThemedText>
      {children ?? <SettingsRows items={section.items} onToggle={onToggle} />}
    </View>
  );
}

const styles = StyleSheet.create({
  wrapper: {
    gap: 12,
    minWidth: 0,
  },
  heading: {
    paddingHorizontal: 4,
    fontSize: 13,
    lineHeight: 18,
    textTransform: 'uppercase',
    letterSpacing: 0.8,
  },
  card: {
    overflow: 'hidden',
    borderWidth: 1,
    borderRadius: 18,
  },
});
