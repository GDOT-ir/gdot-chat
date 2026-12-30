import { useColors } from "@/stores/theme-store";
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { type Href, useRouter } from 'expo-router';
import { Pressable, StyleSheet, Switch, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import type { SettingsItem } from '@/constants/profile-data';

type SettingsRowProps = {
  item: SettingsItem;
  isLast?: boolean;
  onToggle?: (id: string, enabled: boolean) => void;
};

export function SettingsRow({ item, isLast, onToggle }: SettingsRowProps) {
  const colors = useColors();
  const router = useRouter();
  const handlePress = () => {
    if (item.hasToggle) {
      onToggle?.(item.id, !item.enabled);
      return;
    }

    if (item.href) {
      router.push(item.href as Href);
    }
  };

  const actionable = Boolean(item.hasToggle || item.href);

  return (
    <Pressable
      testID={'settings-row-' + item.id}
      disabled={!actionable}
      accessibilityRole={actionable ? 'button' : undefined}
      onPress={actionable ? handlePress : undefined}
      style={({ pressed }) => [
        styles.row,
        {
          borderBottomColor: colors.surfaceBorder,
          borderBottomWidth: isLast ? 0 : StyleSheet.hairlineWidth,
          opacity: pressed ? 0.72 : 1,
        },
      ]}>
      <View style={[styles.iconWrap, { backgroundColor: colors.infoSurface }]}>
        <MaterialIcons name={item.icon} size={22} color={colors.tint} />
      </View>

      <View style={styles.copy}>
        <ThemedText type="defaultSemiBold" style={styles.title}>
          {item.title}
        </ThemedText>
        <ThemedText style={[styles.subtitle, { color: colors.textMuted }]}>
          {item.subtitle}
        </ThemedText>
      </View>

      {item.hasToggle ? (
        <Switch
          testID={'settings-toggle-' + item.id}
          value={item.enabled}
          onValueChange={(enabled) => onToggle?.(item.id, enabled)}
          trackColor={{ false: colors.switchTrackOff, true: colors.tintMuted }}
          thumbColor={item.enabled ? colors.tint : colors.switchThumbOff}
        />
      ) : (
        <View style={styles.valueWrap}>
          {item.value ? (
            <ThemedText style={[styles.value, { color: colors.textMuted }]}>
              {item.value}
            </ThemedText>
          ) : null}
          <MaterialIcons name="chevron-right" size={22} color={colors.textMuted} />
        </View>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: {
    minHeight: 76,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 12,
    gap: 12,
  },
  iconWrap: {
    width: 42,
    height: 42,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 16,
  },
  copy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  title: {
    fontSize: 15,
    lineHeight: 20,
  },
  subtitle: {
    fontSize: 13,
    lineHeight: 18,
  },
  valueWrap: {
    flexDirection: 'row',
    flexShrink: 1,
    minWidth: 0,
    maxWidth: '35%',
    alignItems: 'center',
    gap: 2,
  },
  value: {
    flexShrink: 1,
    minWidth: 0,
    fontSize: 13,
  },
});
