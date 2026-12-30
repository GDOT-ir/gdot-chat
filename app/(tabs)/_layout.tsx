import { Redirect } from "expo-router";
import { TopTabs } from "expo-router/js-top-tabs";
import React from "react";
import { ActivityIndicator, View } from "react-native";

import { SwipeTabBar } from "@/components/swipe-tab-bar";
import { useAuth } from "@/lib/providers/auth-provider";
import { useColors, useLegacyColors } from "@/stores/theme-store";

import { t } from "@/lib/i18n";
export default function TabLayout() {
  const legacyColors = useLegacyColors();
  const colors = useColors();
  const { isLoading, isLoggedIn } = useAuth();

  if (isLoading) {
    return (
      <View
        style={{
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: colors.background,
        }}
      >
        <ActivityIndicator color={colors.tint} />
      </View>
    );
  }

  if (!isLoggedIn) {
    return <Redirect href="/(auth)/login" />;
  }

  return (
    <TopTabs
      tabBarPosition="bottom"
      tabBar={(props) => <SwipeTabBar {...props} />}
      screenOptions={{
        swipeEnabled: true,
        animationEnabled: true,
        tabBarActiveTintColor: legacyColors.tabIconSelected,
        tabBarInactiveTintColor: legacyColors.tabIconDefault,
        lazy: true,
        sceneStyle: { backgroundColor: colors.background },
      }}
    >
      <TopTabs.Screen
        name="contacts"
        options={{ title: t("contacts.title"), tabBarLabel: t("contacts.title") }}
      />
      <TopTabs.Screen
        name="chats"
        options={{ title: t("chats.title"), tabBarLabel: t("chats.title") }}
      />
      <TopTabs.Screen
        name="profile"
        options={{ title: t("nav.profile"), tabBarLabel: t("nav.profile") }}
      />
      <TopTabs.Screen
        name="settings"
        options={{ title: t("nav.settings"), tabBarLabel: t("nav.settings") }}
      />
    </TopTabs>
  );
}
