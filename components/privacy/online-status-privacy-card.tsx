import React from "react";
import { StyleSheet, View } from "react-native";
import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { useI18n } from "@/lib/i18n";
import { pirText as t } from "@/lib/status/pir-status-format";
import type { StatusVisibility } from "@/lib/status/pir-status-types";
import { useOptionalAppServices } from "@/lib/services/app-services-context";
import { usePirStatusStore } from "@/stores/pir-status-store";
import { useColors } from "@/stores/theme-store";

export function OnlineStatusPrivacyCard() {
  useI18n();
  const colors = useColors();
  const visibility = usePirStatusStore((s) => s.visibility);
  const storeSetVisibility = usePirStatusStore((s) => s.setVisibility);
  const services = useOptionalAppServices();
  const setVisibility = (next: StatusVisibility) => {
    if (services?.pirStatusService) services.pirStatusService.setVisibility(next);
    else storeSetVisibility(next);
  };

  const options: { value: StatusVisibility; label: string; testID: string }[] = [
    { value: "contacts", label: t("privacy.onlineStatusContacts"), testID: "privacy-online-status-contacts" },
    { value: "nobody", label: t("privacy.onlineStatusNobody"), testID: "privacy-online-status-nobody" },
  ];

  return (
    <View testID="online-status-privacy-card" style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.surfaceBorder }]}>
      <ThemedText type="defaultSemiBold">{t("privacy.onlineStatusTitle")}</ThemedText>
      <ThemedText style={[styles.sub, { color: colors.textMuted }]}>
        {t("privacy.onlineStatusSub")}
      </ThemedText>
      <View style={styles.row}>
        {options.map((opt) => {
          const selected = visibility === opt.value;
          return (
            <ScalePressable
              key={opt.value}
              testID={opt.testID}
              onPress={() => setVisibility(opt.value)}
              contentStyle={styles.pillContent}
              style={[
                styles.pill,
                {
                  backgroundColor: selected ? colors.tint : colors.surfaceElevated,
                  borderColor: selected ? colors.tint : colors.surfaceBorder,
                },
              ]}
            >
              <ThemedText style={{ color: selected ? colors.background : colors.text }}>
                {opt.label}
              </ThemedText>
            </ScalePressable>
          );
        })}
      </View>
      <ThemedText testID="privacy-online-status-hint" style={[styles.hint, { color: colors.textMuted }]}>
        {t("privacy.onlineStatusReciprocalHint")}
      </ThemedText>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderRadius: 12, borderWidth: 1, padding: 14, gap: 8 },
  sub: { fontSize: 13 },
  row: { flexDirection: "row", gap: 8, marginTop: 4 },
  pill: { flex: 1, paddingVertical: 8, borderRadius: 8, borderWidth: 1 },
  pillContent: { alignItems: "center" },
  hint: { fontSize: 12 },
});
