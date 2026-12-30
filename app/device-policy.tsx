/**
 * Device approval rules (Phase 2 round 9). Three signed settings of the account:
 *   - waiting time before a device added without the recovery code becomes active (24–168 h);
 *   - whether a device may be added by waiting at all, or only by two of your devices / the recovery code;
 *   - whether two other devices may remove a third without the recovery code.
 * Making the rules STRICTER works from this phone (one device signs). Making them LOOSER needs the
 * 24 recovery words. Contacts are told about every change; servers and contacts enforce the same rules.
 */
import type { AppColorScheme } from "@/constants/theme";
import { useColors } from "@/stores/theme-store";
import { useRouter } from "expo-router";
import React, { useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Alert, ScrollView, StyleSheet, Switch, View } from "react-native";
import { useStore } from "zustand";

import { PolicyHistoryList } from "@/components/identity/policy-history-list";
import { ThemedText } from "@/components/themed-text";
import { TextInput } from "@/components/ui/activity-text-input";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { changePolicyFromServices, strengthenPolicyFromServices } from "@/lib/auth/link-flows";
import { parseRecoveryPhrase } from "@/lib/identity/recovery-code";
import { classifyPolicyChange } from "@/lib/identity/transition";
import type { DevicePolicy } from "@/lib/identity/types";
import { useAppServices } from "@/lib/services/app-services-context";
import { friendlyErrorMessage } from "@/lib/ui/friendly-error";

const POLICY_WINDOW_CHOICES = [24, 48, 72, 120, 168] as const;

export default function DevicePolicyScreen() {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const router = useRouter();
  const services = useAppServices();
  const current = useStore(services.deviceLinkService.store, (s) => s.policy);
  const policyHistory = useStore(services.deviceLinkService.store, (s) => s.policyHistory);
  const thisActive = useStore(services.deviceLinkService.store, (s) => s.thisDevice?.state === "ACTIVE");
  const [draft, setDraft] = useState<DevicePolicy>(current);
  const [words, setWords] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void services.deviceLinkService.refresh();
  }, [services.deviceLinkService]);
  // Follow the verified list when it changes under us (another device changed the rules).
  const [prevCurrent, setPrevCurrent] = useState<DevicePolicy>(current);
  if (current !== prevCurrent) {
    setPrevCurrent(current);
    setDraft(current);
  }

  const change = useMemo(() => classifyPolicyChange(current, draft), [current, draft]);
  const needsRecovery = change.weakens;

  const onSave = async () => {
    let entropy: Uint8Array | null = null;
    if (needsRecovery) {
      try {
        entropy = parseRecoveryPhrase(words);
      } catch (e) {
        Alert.alert("Recovery code", friendlyErrorMessage(e, "Check the 24 words.", "device-policy"));
        return;
      }
    }
    setBusy(true);
    try {
      if (needsRecovery) await changePolicyFromServices(services, draft, { entropy: entropy!, passphrase });
      else await strengthenPolicyFromServices(services, draft);
      setWords("");
      setPassphrase("");
      Alert.alert("Saved", "Your contacts will be told that the rules changed.");
      router.back();
    } catch (e) {
      Alert.alert("Could not save", friendlyErrorMessage(e, "Try again.", "device-policy"));
    } finally {
      entropy?.fill(0);
      setBusy(false);
    }
  };

  return (
    <ScrollView contentContainerStyle={styles.container}>
      <ThemedText style={styles.sub}>
        These rules protect your account if someone gets hold of one of your phones. Stricter rules can be set from this phone; looser rules need your recovery code.
      </ThemedText>

      <ThemedText type="defaultSemiBold">Waiting time for a new device</ThemedText>
      <View style={styles.chips}>
        {POLICY_WINDOW_CHOICES.map((h) => (
          <ScalePressable
            key={h}
            testID={`policy-window-${h}`}
            accessibilityRole="radio"
            accessibilityState={{ selected: draft.pendingWindowHours === h }}
            style={[styles.chip, draft.pendingWindowHours === h && styles.chipSelected]}
            onPress={() => setDraft({ ...draft, pendingWindowHours: h })}
          >
            <ThemedText>{`${h} h`}</ThemedText>
          </ScalePressable>
        ))}
      </View>

      <View style={styles.switchRow}>
        <View style={styles.switchText}>
          <ThemedText type="defaultSemiBold">New devices need two of my devices</ThemedText>
          <ThemedText style={styles.sub}>No waiting-time option: a new device joins only when a second device of yours also approves, or with your recovery code.</ThemedText>
        </View>
        <Switch testID="policy-add-cosign" value={draft.addMode === "cosign"} onValueChange={(v) => setDraft({ ...draft, addMode: v ? "cosign" : "pending" })} />
      </View>

      <View style={styles.switchRow}>
        <View style={styles.switchText}>
          <ThemedText type="defaultSemiBold">Let two devices remove another device</ThemedText>
          <ThemedText style={styles.sub}>Off: only your recovery code removes a device. On: two other devices can remove a third one together (the account key is not replaced then). This needs 3 or more active devices, because the device being removed can never approve its own removal, and it cannot remove a device that approved another device still in your list. In those cases use your 24 recovery words.</ThemedText>
        </View>
        <Switch testID="policy-remove-cosign" value={draft.removeByDevices === "cosign"} onValueChange={(v) => setDraft({ ...draft, removeByDevices: v ? "cosign" : "off" })} />
      </View>

      {needsRecovery ? (
        <>
          <ThemedText style={styles.warn} testID="policy-needs-recovery">
            This makes your account easier to change, so it needs your 24 recovery words.
          </ThemedText>
          <TextInput testID="policy-recovery-words" style={[styles.input, styles.words]} multiline autoCapitalize="none" autoCorrect={false} placeholder="24 recovery words" value={words} onChangeText={setWords} />
          <TextInput testID="policy-recovery-passphrase" style={styles.input} secureTextEntry autoCapitalize="none" placeholder="Extra recovery password (only if you set one)" value={passphrase} onChangeText={setPassphrase} />
        </>
      ) : null}

      <ScalePressable testID="policy-save" style={[styles.button, (!change.changed || busy || (!thisActive && !needsRecovery)) && styles.disabled]} contentStyle={{ alignItems: "center" }} disabled={!change.changed || busy || (!thisActive && !needsRecovery)} onPress={() => void onSave()}>
        {busy ? <ActivityIndicator color={colors.onTint} /> : <ThemedText style={styles.buttonText}>Save rules</ThemedText>}
      </ScalePressable>

      <PolicyHistoryList
        entries={policyHistory}
        title="Rule change history"
        emptyText="No rule changes yet — still on default rules."
        testIDPrefix="policy-history"
      />
    </ScrollView>
  );
}

const createStyles = (colors: AppColorScheme) => StyleSheet.create({
  container: { padding: 20, gap: 12 },
  sub: { opacity: 0.75 },
  warn: { color: colors.warning },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  chip: { borderWidth: 1, borderColor: colors.surfaceBorder, borderRadius: 20, paddingVertical: 8, paddingHorizontal: 14 },
  chipSelected: { borderColor: colors.tint, borderWidth: 2 },
  switchRow: { flexDirection: "row", alignItems: "center", gap: 12 },
  switchText: { flex: 1, gap: 2 },
  input: { borderWidth: 1, borderColor: colors.inputBorder, borderRadius: 10, padding: 12, fontSize: 16 },
  words: { minHeight: 90, textAlignVertical: "top" },
  button: { backgroundColor: colors.tint, padding: 14, borderRadius: 10, alignItems: "center" },
  disabled: { opacity: 0.5 },
  buttonText: { color: colors.onTint, fontWeight: "600" },
});
