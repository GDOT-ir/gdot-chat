/**
 * Phase 3 round 4 — server profiles: every server this phone has an account (or a saved address)
 * on. Each server keeps its own chats, keys and media; one app PIN unlocks them all. Switching
 * restarts the app on the other server (unlock again with the same PIN). Only the active server
 * receives messages (decision 4).
 */
import { useColors } from "@/stores/theme-store";
import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import { type Href, useRouter, useFocusEffect } from "expo-router";
import React, { useCallback, useState } from "react";
import { Alert, ScrollView, View } from "react-native";

import { PrimaryButton, SecondaryButton, useServerUi } from "@/components/servers/server-ui";
import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { trustLabel } from "@/lib/servers/server-ui-text";
import type { ServerProfile } from "@/lib/servers/profile-types";
import { useAppServices } from "@/lib/services/app-services-context";
import { friendlyErrorMessage } from "@/lib/ui/friendly-error";

export default function ServersScreen() {
  const colors = useColors();
  const ui = useServerUi();
  const router = useRouter();
  const services = useAppServices();
  const [profiles, setProfiles] = useState<ServerProfile[] | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    services.profiles
      .list()
      .then((r) => {
        setProfiles(r.profiles);
        setActiveId(r.activeId);
      })
      .catch((e: unknown) => setError(friendlyErrorMessage(e, "Could not read the server list.", "servers")));
  }, [services]);
  useFocusEffect(load);

  const switchTo = (p: ServerProfile) => {
    Alert.alert(
      "Switch to " + p.displayName + "?",
      "The app restarts on this server. Unlock with your app PIN. While you use it, your other servers don't receive messages until you switch back.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Switch",
          onPress: () => {
            void services.profiles
              .switchTo(p.id)
              .then((restarted) => {
                if (!restarted) Alert.alert("Restart the app", "Close the app completely and open it again to use " + p.displayName + ".");
              })
              .catch((e: unknown) => Alert.alert("Can't switch", friendlyErrorMessage(e, "Unknown error", "servers")));
          },
        },
      ],
    );
  };

  return (
    <ScrollView contentContainerStyle={ui.container} testID="servers-screen">
      <ThemedText style={ui.muted}>
        Each server has its own account and chats on this phone. One app PIN unlocks all of them. Only the server you are using receives messages.
      </ThemedText>
      {error ? <ThemedText style={ui.error}>{error}</ThemedText> : null}
      {(profiles ?? []).map((p) => {
        const active = p.id === activeId;
        return (
          <ScalePressable
            key={p.id}
            testID={"server-row-" + p.id}
            accessibilityRole="button"
            style={[ui.card, active ? { borderColor: colors.tint, borderWidth: 2 } : null]}
            contentStyle={{ gap: 6 }}
            onPress={() => router.push(("/server-detail?id=" + encodeURIComponent(p.id)) as Href)}
          >
            <View style={ui.row}>
              <MaterialIcons name={active ? "radio-button-checked" : "dns"} size={22} color={active ? colors.tint : colors.textMuted} />
              <View style={{ flex: 1 }}>
                <ThemedText type="defaultSemiBold">{p.displayName}</ThemedText>
                <ThemedText style={ui.muted}>{p.baseUrl}</ThemedText>
                <ThemedText testID={"server-trust-" + p.id} style={p.trustMode === "pinned" ? ui.muted : ui.warn}>
                  {trustLabel(p)}
                  {active ? " · in use" : ""}
                  {!p.accountCreated ? " · no account yet" : ""}
                </ThemedText>
              </View>
              <MaterialIcons name="chevron-right" size={22} color={colors.textMuted} />
            </View>
            {!active ? <SecondaryButton label="Switch to this server" testID={"server-switch-" + p.id} onPress={() => switchTo(p)} /> : null}
          </ScalePressable>
        );
      })}
      <PrimaryButton label="Add a server" testID="servers-add" onPress={() => router.push("/server-add" as Href)} />
    </ScrollView>
  );
}
