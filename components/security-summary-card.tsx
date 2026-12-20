import { useMemo } from "react";
import type { AppColorScheme } from "@/constants/theme";
import { useColors } from "@/stores/theme-store";
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { Alert, Pressable, StyleSheet, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { useColorScheme } from '@/hooks/use-color-scheme';

export function SecuritySummaryCard() {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const colorScheme = useColorScheme() ?? 'light';
  const isDark = colorScheme === 'dark';

  return (
    <Pressable
      onPress={() =>
        Alert.alert(
          'Safety checkup',
          'Security review screens will be connected when account flows are added.'
        )
      }
      style={({ pressed }) => [
        styles.card,
        {
          backgroundColor: colors.successSurface,
          borderColor: colors.successBorder,
          opacity: pressed ? 0.78 : 1,
        },
      ]}>
      <View style={styles.iconWrap}>
        <MaterialIcons name="lock" size={24} color={colors.success} />
      </View>
      <View style={styles.copy}>
        <ThemedText type="defaultSemiBold" style={styles.title}>
          Safety checkup
        </ThemedText>
        <ThemedText style={[styles.subtitle, { color: colors.textSecondary }]}>
          Two-step verification, device sessions, and privacy controls are ready to review.
        </ThemedText>
      </View>
      <MaterialIcons name="chevron-right" size={24} color={colors.success} />
    </Pressable>
  );
}

const createStyles = (colors: AppColorScheme) => StyleSheet.create({
  card: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
    borderRadius: 26,
    padding: 18,
    gap: 12,
  },
  iconWrap: {
    width: 48,
    height: 48,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 18,
    backgroundColor: colors.surfaceElevated,
  },
  copy: {
    flex: 1,
    gap: 4,
  },
  title: {
    fontSize: 16,
  },
  subtitle: {
    fontSize: 13,
    lineHeight: 18,
  },
});
