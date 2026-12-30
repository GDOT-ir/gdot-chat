/**
 * Safety checkup: a checklist of real account status, each row opening the screen that fixes it.
 */
import { type Href, useFocusEffect, useRouter } from "expo-router";
import React, { useCallback, useState } from "react";
import { ScrollView, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { GROUP_ANCHOR_PREFIX } from "@/lib/db/conversation-store";
import { useAppLock } from "@/lib/providers/app-lock-provider";
import { useAppServices } from "@/lib/services/app-services-context";
import { buildCheckupItems, toneMark, type CheckItem, type CheckupFacts } from "@/lib/ui/safety-checkup";
import { useColors } from "@/stores/theme-store";

export default function SafetyCheckupScreen() {
  const colors = useColors();
  const router = useRouter();
  const { lockPrefs } = useAppLock();
  const services = useAppServices();
  const [items, setItems] = useState<CheckItem[]>(() =>
    buildCheckupItems({
      lockMode: null,
      lockPrefs: null,
      lastBackupAt: undefined,
      deviceCount: null,
      unverifiedContacts: null,
      contactCount: null,
      messagePolicy: null,
      now: Date.now(),
    }),
  );

  const load = useCallback(async () => {
    const facts: CheckupFacts = {
      lockMode: null,
      lockPrefs: lockPrefs ?? null,
      lastBackupAt: undefined,
      deviceCount: null,
      unverifiedContacts: null,
      contactCount: null,
      messagePolicy: null,
      now: Date.now(),
    };
    try {
      facts.lockMode = await services.kekManager.getLockMode();
    } catch {
      facts.lockMode = null;
    }
    try {
      const status = await services.backupService.status();
      facts.lastBackupAt = status.lastBackupAt;
    } catch {
      facts.lastBackupAt = undefined;
    }
    try {
      await services.deviceLinkService.refresh();
      const state = services.deviceLinkService.store.getState();
      facts.deviceCount = state.loaded && !state.error ? state.devices.length : null;
    } catch {
      facts.deviceCount = null;
    }
    try {
      const conversations = await services.conversationStore.listAll();
      const peers = conversations.filter((c) => !c.peerUserId.startsWith(GROUP_ANCHOR_PREFIX));
      let unverified = 0;
      for (const peer of peers) {
        const status = await services.contactTrust.status(peer.peerUserId);
        if (!status.verified) unverified += 1;
      }
      facts.contactCount = peers.length;
      facts.unverifiedContacts = unverified;
    } catch {
      facts.contactCount = null;
      facts.unverifiedContacts = null;
    }
    try {
      facts.messagePolicy = await services.sealedSenderService.getPolicy();
    } catch {
      facts.messagePolicy = null;
    }
    setItems(buildCheckupItems(facts));
  }, [lockPrefs, services]);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: colors.background }]} edges={["bottom"]}>
      <ScrollView testID="safety-checkup-screen" contentContainerStyle={styles.content}>
        <ThemedText type="title">Safety checkup</ThemedText>
        <ThemedText style={{ color: colors.textMuted }}>
          Tap a row to open the screen where you can review or change it.
        </ThemedText>
        {items.map((item) => (
          <ScalePressable
            key={item.id}
            testID={"safety-checkup-" + item.id}
            accessibilityRole="button"
            disabled={!item.href}
            onPress={() => {
              if (item.href) router.push(item.href as Href);
            }}
            style={[styles.row, { backgroundColor: colors.surfaceElevated, borderColor: colors.surfaceBorder }]}
            contentStyle={styles.rowContent}
          >
            <ThemedText testID={"safety-checkup-" + item.id + "-mark"} style={styles.mark}>
              {toneMark(item.tone)}
            </ThemedText>
            <View style={styles.copy}>
              <ThemedText type="defaultSemiBold">{item.title}</ThemedText>
              <ThemedText testID={"safety-checkup-" + item.id + "-detail"} style={{ color: colors.textMuted }}>
                {item.detail}
              </ThemedText>
            </View>
          </ScalePressable>
        ))}
        <ScalePressable
          testID="safety-checkup-privacy"
          accessibilityRole="button"
          onPress={() => router.push("/privacy" as Href)}
          style={[styles.row, { backgroundColor: colors.surfaceElevated, borderColor: colors.surfaceBorder }]}
          contentStyle={styles.rowContent}
        >
          <View style={styles.copy}>
            <ThemedText type="defaultSemiBold">Privacy and safety</ThemedText>
            <ThemedText style={{ color: colors.textMuted }}>Blocked contacts, who can message you, and invite links.</ThemedText>
          </View>
        </ScalePressable>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  content: { padding: 16, gap: 12 },
  row: { borderWidth: 1, borderRadius: 14, padding: 14 },
  rowContent: { flexDirection: "row", alignItems: "center", gap: 12 },
  mark: { fontSize: 20 },
  copy: { flex: 1, minWidth: 0, gap: 4 },
});
