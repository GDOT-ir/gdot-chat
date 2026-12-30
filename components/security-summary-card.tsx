import { useMemo } from "react";
import type { AppColorScheme } from "@/constants/theme";
import { useColors } from "@/stores/theme-store";
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { Pressable, StyleSheet, View } from 'react-native';
import { type Href, useRouter } from 'expo-router';

import { ThemedText } from '@/components/themed-text';

export function SecuritySummaryCard() {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const router = useRouter();

  return (
    <Pressable
      testID="settings-security-summary-card"
      onPress={() => router.push('/safety-checkup' as Href)}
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
          Check app lock, backups, your devices, and contacts.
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
    borderRadius: 18,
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
    minWidth: 0,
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
