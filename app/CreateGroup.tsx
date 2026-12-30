import { useKeyboardPrivacyProps } from "@/lib/ui/keyboard-privacy-props";
import { listDrawDistance, useLighterMode } from "@/lib/ui/lighter-mode";
import { FlashList } from "@shopify/flash-list";
import { Stack, useRouter } from "expo-router";
import React, { useState } from "react";
import {
  ActivityIndicator,
  StyleSheet,
} from "react-native";

import { TextInput } from "@/components/ui/activity-text-input";
import { SafeAreaView } from "react-native-safe-area-context";

import { ScreenTopAccent } from "@/components/screen-top-accent";
import { ThemedText } from "@/components/themed-text";
import { ThemedView } from "@/components/themed-view";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { useAppServices } from "@/lib/services/app-services-context";
import { useColors } from "@/stores/theme-store";
import { friendlyErrorMessage } from "@/lib/ui/friendly-error";

import { t } from "@/lib/i18n";
type PickUser = { userId: string; username: string };

export default function CreateGroupScreen() {
  const { lighterInterface } = useLighterMode();
  const [groupName, setGroupName] = useState("");
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<PickUser[]>([]);
  const [selected, setSelected] = useState<PickUser[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const router = useRouter();
  const colors = useColors();
  const keyboardPrivacy = useKeyboardPrivacyProps();
  const { usersApi, groupsApi, groupSenderKeyService, groupSyncService, identityStore } =
    useAppServices();

  const canSubmit = groupName.trim().length > 0 && selected.length > 0 && !busy;

  const search = async (q: string) => {
    setQuery(q);
    if (q.trim().length < 2) {
      setResults([]);
      return;
    }
    try {
      const found = await usersApi.search(q.trim());
      setResults(
        found.map((u) => ({ userId: u.id, username: u.username })),
      );
    } catch {
      setResults([]);
    }
  };

  const toggle = (u: PickUser) => {
    setSelected((prev) =>
      prev.some((x) => x.userId === u.userId)
        ? prev.filter((x) => x.userId !== u.userId)
        : [...prev, u],
    );
  };

  const createNewGroup = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    try {
      const title = groupName.trim();
      const group = await groupsApi.create({
        memberUserIds: selected.map((s) => s.userId),
        encryptedMetadataBase64: null,
      });
      const local = await identityStore.getLocalIdentity();
      if (local) {
        groupSenderKeyService.setLocalIdentity(local.userId, local.deviceId);
      }
      // BUG-01: local membership comes from the server, via the same sync every
      // member's device runs (start-up, list load, SignalR "created"). The sync
      // creates + distributes our v2 sender key to every member device.
      await groupSyncService.syncGroup(group.id, group);
      if (local) {
        try {
          await groupSenderKeyService.setGroupTitle(group.id, title);
        } catch {
          // Saved locally when possible; retries via catch-up.
        }
        for (const s of selected) {
          try {
            await groupSenderKeyService.sendGroupControl(group.id, "added", {
              subjectUserId: s.userId,
            });
          } catch {
            // best-effort
          }
        }
      }
      router.replace({
        pathname: "/GroupRoom" as never,
        params: { id: group.id, name: title },
      });
    } catch (e) {
      setError(friendlyErrorMessage(e, t("common.somethingWrong"), "CreateGroup"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <ThemedView style={styles.root}>
      <Stack.Screen options={{ title: t("chats.createGroupA11y") }} />
      <ScreenTopAccent />
      <SafeAreaView style={styles.safe} edges={["bottom"]}>
        <ThemedText style={styles.label}>{t("groups.name")}</ThemedText>
        <TextInput
{...keyboardPrivacy}
          testID="create-group-name"
          style={[
            styles.input,
            {
              color: colors.text,
              borderColor: colors.surfaceBorder,
              backgroundColor: colors.surfaceElevated,
            },
          ]}
          value={groupName}
          onChangeText={setGroupName}
          placeholder={t("groups.namePlaceholder")}
          placeholderTextColor={colors.textMuted}
        />

        <ThemedText style={styles.label}>{t("groups.addMembers")}</ThemedText>
        <TextInput
{...keyboardPrivacy}
          testID="create-group-search"
          style={[
            styles.input,
            {
              color: colors.text,
              borderColor: colors.surfaceBorder,
              backgroundColor: colors.surfaceElevated,
            },
          ]}
          value={query}
          onChangeText={(t) => void search(t)}
          placeholder={t("groups.searchPlaceholder")}
          placeholderTextColor={colors.textMuted}
          autoCapitalize="none"
        />

        <ThemedText style={styles.selected}>
          {t("groups.selected")} {selected.map((s) => s.username).join(", ") || "none"}
        </ThemedText>

        <FlashList
          drawDistance={listDrawDistance(lighterInterface)}
          data={results}
          keyExtractor={(i) => i.userId}
          style={styles.list}
          renderItem={({ item }) => (
            <ScalePressable
              testID={`pick-user-${item.username}`}
              onPress={() => toggle(item)}
              style={[
                styles.row,
                {
                  backgroundColor: colors.surfaceElevated,
                  borderColor: colors.surfaceBorder,
                },
              ]}
            >
              <ThemedText>{item.username}</ThemedText>
            </ScalePressable>
          )}
        />

        {error ? (
          <ThemedText style={{ color: colors.error }}>{error}</ThemedText>
        ) : null}

        <ScalePressable
          testID="create-group-submit"
          disabled={!canSubmit}
          onPress={() => void createNewGroup()}
          style={[
            styles.submit,
            {
              backgroundColor: canSubmit ? colors.tint : colors.surfaceBorder,
            },
          ]}
          contentStyle={{ alignItems: "center" }}
        >
          {busy ? (
            <ActivityIndicator color={colors.onTint} />
          ) : (
            <ThemedText style={[styles.submitText, { color: colors.onTint }]}>{t("chats.createGroupA11y")}</ThemedText>
          )}
        </ScalePressable>
      </SafeAreaView>
    </ThemedView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  safe: { flex: 1, padding: 16, gap: 10 },
  label: { fontWeight: "600", marginTop: 4 },
  input: {
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  selected: { opacity: 0.8 },
  list: { flex: 1 },
  row: {
    padding: 12,
    borderRadius: 12,
    borderWidth: 1,
    marginBottom: 8,
  },
  submit: {
    paddingVertical: 14,
    borderRadius: 14,
    alignItems: "center",
  },
  submitText: { fontWeight: "700" },
});
