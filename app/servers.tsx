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

import { t } from "@/lib/i18n";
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
      .catch((e: unknown) => setError(friendlyErrorMessage(e, t("servers.readFailed"), "servers")));
  }, [services]);
  useFocusEffect(load);

  const switchTo = (p: ServerProfile) => {
    Alert.alert(
      t("servers.switchConfirm", { name: p.displayName }),
      t("servers.switchBody"),
      [
        { text: t("mesh.cancel"), style: "cancel" },
        {
          text: t("servers.switchAction"),
          onPress: () => {
            void services.profiles
              .switchTo(p.id)
              .then((restarted) => {
                if (!restarted) Alert.alert(t("common.restartAppTitle"), t("servers.restartToUse", { name: p.displayName }));
              })
              .catch((e: unknown) => Alert.alert(t("servers.cantSwitch"), friendlyErrorMessage(e, t("serverDetail.unknownError"), "servers")));
          },
        },
      ],
    );
  };

  return (
    <ScrollView contentContainerStyle={ui.container} testID="servers-screen">
      <ThemedText style={ui.muted}>
        {t("servers.intro")}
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
                  {active ? t("servers.inUse") : ""}
                  {!p.accountCreated ? t("servers.noAccount") : ""}
                </ThemedText>
              </View>
              <MaterialIcons name="chevron-right" size={22} color={colors.textMuted} />
            </View>
            {!active ? <SecondaryButton label={t("servers.switch")} testID={"server-switch-" + p.id} onPress={() => switchTo(p)} /> : null}
          </ScalePressable>
        );
      })}
      <PrimaryButton label={t("servers.add")} testID="servers-add" onPress={() => router.push("/server-add" as Href)} />
    </ScrollView>
  );
}
