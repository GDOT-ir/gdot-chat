import { listDrawDistance, useLighterMode } from "@/lib/ui/lighter-mode";
import { Stack, useFocusEffect } from "expo-router";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { FlashList } from "@shopify/flash-list";
import { ActivityIndicator, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import type { AppColorScheme } from "@/constants/theme";
import type { BlockedSender } from "@/lib/db/blocked-sender-store";
import { useAppServices } from "@/lib/services/app-services-context";
import { useColors } from "@/stores/theme-store";

export default function BlockedUsersScreen() {
  const { lighterInterface } = useLighterMode();
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const { syncService, blockedSenderStore } = useAppServices();
  const [items, setItems] = useState<BlockedSender[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      const list = syncService?.listBlockedSenders
        ? await syncService.listBlockedSenders()
        : blockedSenderStore?.list
          ? await blockedSenderStore.list()
          : [];
      setItems(list);
    } finally {
      setLoading(false);
    }
  }, [syncService, blockedSenderStore]);

  useFocusEffect(
    useCallback(() => {
      void reload();
    }, [reload]),
  );

  useEffect(() => {
    if (!syncService?.onMessageRequestsChanged) return;
    return syncService.onMessageRequestsChanged(() => {
      void reload();
    });
  }, [syncService, reload]);

  const handleUnblock = async (senderKey: string) => {
    setBusyKey(senderKey);
    try {
      if (syncService?.unblockSender) {
        await syncService.unblockSender(senderKey);
      } else if (blockedSenderStore?.unblock) {
        await blockedSenderStore.unblock(senderKey);
      }
      await reload();
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <SafeAreaView
      testID="blocked-users-screen"
      style={styles.container}
      edges={["bottom"]}
    >
      <Stack.Screen
        options={{
          title: "Blocked users",
          headerStyle: { backgroundColor: colors.surfaceElevated },
          headerTintColor: colors.text,
          headerShadowVisible: false,
        }}
      />
      {loading ? (
        <View style={styles.center}>
          <ActivityIndicator color={colors.tint} />
        </View>
      ) : (
        <FlashList
          drawDistance={listDrawDistance(lighterInterface)}
          data={items}
          keyExtractor={(item) => item.senderKey}
          contentContainerStyle={styles.list}
          ListEmptyComponent={
            <View style={styles.emptyWrap}>
              <ThemedText
                type="defaultSemiBold"
                lightColor={colors.text}
                darkColor={colors.text}
              >
                No blocked users
              </ThemedText>
              <ThemedText
                style={styles.emptySub}
                lightColor={colors.textMuted}
                darkColor={colors.textMuted}
              >
                Blocked people are saved only on this phone, encrypted.
                Their future messages are silently dropped without notifying them.
              </ThemedText>
            </View>
          }
          renderItem={({ item }) => {
            const title =
              item.senderUsername ??
              item.senderUserId ??
              item.senderDeviceId ??
              item.senderKey;
            const subtitle =
              item.senderUsername && item.senderUserId
                ? item.senderUserId
                : item.senderDeviceId ?? undefined;
            const busy = busyKey === item.senderKey;
            return (
              <View
                testID={`blocked-user-row-${item.senderKey}`}
                style={styles.row}
              >
                <View style={styles.copy}>
                  <ThemedText
                    type="defaultSemiBold"
                    numberOfLines={1}
                    lightColor={colors.text}
                    darkColor={colors.text}
                  >
                    {title}
                  </ThemedText>
                  {subtitle && subtitle !== title ? (
                    <ThemedText
                      numberOfLines={1}
                      style={styles.subtitle}
                      lightColor={colors.textMuted}
                      darkColor={colors.textMuted}
                    >
                      {subtitle}
                    </ThemedText>
                  ) : null}
                </View>
                <ScalePressable
                  testID={`unblock-user-${item.senderKey}`}
                  accessibilityRole="button"
                  disabled={busy}
                  onPress={() => void handleUnblock(item.senderKey)}
                  style={styles.unblockBtn}
                >
                  <ThemedText
                    style={styles.unblockText}
                    lightColor={colors.text}
                    darkColor={colors.text}
                  >
                    {busy ? "Unblocking..." : "Unblock"}
                  </ThemedText>
                </ScalePressable>
              </View>
            );
          }}
        />
      )}
    </SafeAreaView>
  );
}

const createStyles = (colors: AppColorScheme) =>
  StyleSheet.create({
    container: {
      flex: 1,
      backgroundColor: colors.background,
    },
    center: {
      flex: 1,
      alignItems: "center",
      justifyContent: "center",
    },
    list: {
      padding: 16,
      gap: 10,
    },
    emptyWrap: {
      marginTop: 40,
      padding: 20,
      borderRadius: 18,
      borderWidth: 1,
      borderColor: colors.surfaceBorder,
      backgroundColor: colors.surfaceElevated,
      gap: 8,
    },
    emptySub: {
      fontSize: 13,
      lineHeight: 19,
    },
    row: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 12,
      padding: 14,
      borderRadius: 16,
      borderWidth: 1,
      borderColor: colors.surfaceBorder,
      backgroundColor: colors.surfaceElevated,
    },
    copy: {
      flex: 1,
      gap: 2,
    },
    subtitle: {
      fontSize: 12,
    },
    unblockBtn: {
      paddingHorizontal: 14,
      paddingVertical: 8,
      borderRadius: 12,
      borderWidth: 1,
      borderColor: colors.surfaceBorder,
      backgroundColor: colors.surface,
    },
    unblockText: {
      fontSize: 13,
      fontWeight: "600",
    },
  });
