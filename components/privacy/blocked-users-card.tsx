import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import { useFocusEffect, useRouter } from "expo-router";
import React, { useCallback, useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { useAppServices } from "@/lib/services/app-services-context";
import { useColors } from "@/stores/theme-store";

import { t } from "@/lib/i18n";
export function BlockedUsersCard() {
  const colors = useColors();
  const router = useRouter();
  const { syncService, blockedSenderStore } = useAppServices();
  const [count, setCount] = useState(0);

  const refresh = useCallback(async () => {
    try {
      const list = syncService?.listBlockedSenders
        ? await syncService.listBlockedSenders()
        : blockedSenderStore?.list
          ? await blockedSenderStore.list()
          : [];
      setCount(list.length);
    } catch {
      // Ignore while locked.
    }
  }, [syncService, blockedSenderStore]);

  useFocusEffect(
    useCallback(() => {
      void refresh();
    }, [refresh]),
  );

  useEffect(() => {
    if (!syncService?.onMessageRequestsChanged) return;
    return syncService.onMessageRequestsChanged(() => {
      void refresh();
    });
  }, [syncService, refresh]);

  return (
    <ScalePressable
      testID="settings-blocked-users-card"
      accessibilityRole="button"
      accessibilityLabel={t("nav.blockedUsers")}
      onPress={() => router.push("/blocked-users" as never)}
      style={[
        styles.card,
        {
          backgroundColor: colors.surfaceElevated,
          borderColor: colors.surfaceBorder,
        },
      ]}
    >
      <View style={styles.row}>
        <MaterialIcons name="block" size={24} color={colors.tint} />
        <View style={styles.copy}>
          <ThemedText type="defaultSemiBold">{t("nav.blockedUsers")}</ThemedText>
          <ThemedText
            testID="settings-blocked-users-count"
            lightColor={colors.textMuted}
            darkColor={colors.textMuted}
            style={styles.subtitle}
          >
            {count === 0
              ? t("blocked.noSenders")
              : count === 1
                ? t("blocked.oneSender")
                : t("blocked.manySenders", { count: count })}
          </ThemedText>
        </View>
        <MaterialIcons name="chevron-right" size={22} color={colors.textMuted} />
      </View>
    </ScalePressable>
  );
}

const styles = StyleSheet.create({
  card: {
    borderRadius: 18,
    borderWidth: 1,
    padding: 16,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  copy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  subtitle: {
    fontSize: 13,
  },
});
