import { Redirect } from "expo-router";
import { TopTabs } from "expo-router/js-top-tabs";
import React from "react";
import { ActivityIndicator, View } from "react-native";

import { SwipeTabBar } from "@/components/swipe-tab-bar";
import { useAuth } from "@/lib/providers/auth-provider";
import { useColors, useLegacyColors } from "@/stores/theme-store";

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
        options={{ title: "Contacts", tabBarLabel: "Contacts" }}
      />
      <TopTabs.Screen
        name="chats"
        options={{ title: "Chats", tabBarLabel: "Chats" }}
      />
      <TopTabs.Screen
        name="profile"
        options={{ title: "Profile", tabBarLabel: "Profile" }}
      />
      <TopTabs.Screen
        name="settings"
        options={{ title: "Settings", tabBarLabel: "Settings" }}
      />
    </TopTabs>
  );
}
