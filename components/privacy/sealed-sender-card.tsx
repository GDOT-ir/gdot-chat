/**
 * Round 6 Part 6a — Settings card for Sealed Sender metadata protection.
 * Lets the user choose between "Contacts only" (default, via delivery access keys)
 * and "Anyone" (allows sealed message requests from strangers without a key),
 * and rotate their delivery access key.
 */
import { useColors } from "@/stores/theme-store";
import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import React, { useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { WhatsThis } from "@/components/whats-this";
import { useColorScheme } from "@/hooks/use-color-scheme";
import type { SealedDeliveryPolicy } from "@/lib/session/sealed-sender-service";
import { useAppServices } from "@/lib/services/app-services-context";

const POLICIES: { id: SealedDeliveryPolicy; label: string; hint: string }[] = [
  {
    id: "contacts",
    label: "Contacts only",
    hint: "Only contacts and group members can send you messages without the server seeing who they are",
  },
  {
    id: "anyone",
    label: "Anyone",
    hint: "Anyone can send you a message request this way, even without your invite code",
  },
];

export function SealedSenderCard() {
  const colors = useColors();
  const { sealedSenderService } = useAppServices();
  const isDark = (useColorScheme() ?? "light") === "dark";
  const configured = sealedSenderService?.isConfigured() ?? false;
  const [policy, setPolicy] = useState<SealedDeliveryPolicy>("contacts");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!sealedSenderService) return;
    void sealedSenderService.getPolicy().then(setPolicy).catch(() => {});
  }, [sealedSenderService]);

  const handleSelect = async (next: SealedDeliveryPolicy) => {
    if (!sealedSenderService || busy || next === policy) return;
    setBusy(true);
    setNotice(null);
    try {
      await sealedSenderService.setPolicy(next);
      setPolicy(next);
    } catch {
      setNotice("Could not save this setting. Try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <View
      testID="settings-sealed-sender-card"
      style={[
        styles.card,
        {
          backgroundColor: colors.surfaceElevated,
          borderColor: colors.surfaceBorder,
        },
      ]}
    >
      <View style={styles.header}>
        <MaterialIcons name="verified-user" size={24} color={colors.tint} />
        <View style={styles.copy}>
          <ThemedText type="defaultSemiBold">Hiding who sent a message</ThemedText>
          <ThemedText
            testID="settings-sealed-sender-status"
            lightColor={colors.textMuted}
            darkColor={colors.textMuted}
            style={styles.subtitle}
          >
            {configured
              ? "On: the server can't see who sent each message"
              : "Not ready yet: waiting for your server"}
          </ThemedText>
        </View>
      </View>

      <View style={styles.modes}>
        {POLICIES.map((p) => {
          const selected = policy === p.id;
          return (
            <ScalePressable
              key={p.id}
              testID={"settings-sealed-policy-" + p.id}
              accessibilityRole="button"
              accessibilityState={{ selected }}
              disabled={busy}
              onPress={() => void handleSelect(p.id)}
              style={[
                styles.modeBtn,
                {
                  backgroundColor: selected
                    ? colors.tint
                    : isDark
                      ? colors.surfaceElevated
                      : colors.surfaceElevated,
                  borderColor: selected ? colors.tint : colors.surfaceBorder,
                },
              ]}
              contentStyle={{ gap: 2 }}
            >
              <ThemedText
                style={[styles.modeLabel, { color: selected ? colors.onTint : colors.text }]}
              >
                {p.label}
              </ThemedText>
              <ThemedText
                style={[styles.modeHint, { color: selected ? colors.onTint : colors.textMuted }]}
              >
                {p.hint}
              </ThemedText>
            </ScalePressable>
          );
        })}
      </View>

      <WhatsThis
        testID="settings-sealed-sender-help"
        text="Normally the server can't see who sent you a message. Here you choose who may send you messages this way. To make old invite links stop working, open Settings → Advanced."
      />

      {notice ? (
        <ThemedText testID="settings-sealed-notice" style={styles.notice} lightColor={colors.textSecondary} darkColor={colors.textSecondary}>
          {notice}
        </ThemedText>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderRadius: 18, borderWidth: 1, padding: 14, gap: 10 },
  header: { flexDirection: "row", alignItems: "center", gap: 10 },
  copy: { flex: 1, minWidth: 0, gap: 2 },
  subtitle: { fontSize: 12, lineHeight: 16 },
  modes: { gap: 8 },
  modeBtn: { borderRadius: 12, borderWidth: 1, paddingHorizontal: 12, paddingVertical: 10, gap: 2 },
  modeLabel: { fontSize: 14, fontWeight: "600" },
  modeHint: { fontSize: 12, lineHeight: 16 },
  rotateBtn: { borderRadius: 10, borderWidth: 1, paddingVertical: 9, paddingHorizontal: 12, alignItems: "center" },
  rotateContent: { alignItems: "center", justifyContent: "center" },
  rotateLabel: { fontSize: 13 },
  notice: { fontSize: 12, lineHeight: 16 },
});
