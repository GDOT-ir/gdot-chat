/**
 * One-time confirmation for a group created before signed membership.
 * Verified members start checked. Anyone not verified is highlighted and starts unchecked,
 * so a server-added member is not signed in unless the admin chooses them.
 */
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import React, { useCallback, useEffect, useState } from "react";
import { ScrollView, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import type { GroupMember } from "@/lib/api/groups-api";
import { signGenesis } from "@/lib/session/group-membership-sign";
import { useAppServices } from "@/lib/services/app-services-context";
import { useColors } from "@/stores/theme-store";

type Row = GroupMember & { state: "Verified" | "Not verified" | "Key changed"; checked: boolean };

export default function GroupMembershipConfirmScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const colors = useColors();
  const { groupsApi, contactTrust, ownIdentityStore, hardwareKeys, deviceListStore, peerDirectory, groupSyncService } = useAppServices();
  const [rows, setRows] = useState<Row[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!id) return;
    const own = await ownIdentityStore.get();
    const list = (await groupsApi.listMembers(id)).filter((m: GroupMember) => !m.leftAt);
    const next: Row[] = [];
    for (const m of list) {
      const status = await contactTrust.status(m.userId).catch(() => null);
      const state = status?.mikChanged ? "Key changed" : status?.verified ? "Verified" : "Not verified";
      const self = m.userId === own?.userId;
      next.push({ ...m, state, checked: self || state === "Verified" });
    }
    setRows(next);
  }, [contactTrust, groupsApi, id, ownIdentityStore]);

  useEffect(() => {
    if (!id) return;
    let alive = true;
    void (async () => {
      const own = await ownIdentityStore.get();
      const list = (await groupsApi.listMembers(id)).filter((m: GroupMember) => !m.leftAt);
      const next: Row[] = [];
      for (const m of list) {
        const status = await contactTrust.status(m.userId).catch(() => null);
        const state = status?.mikChanged ? "Key changed" : status?.verified ? "Verified" : "Not verified";
        const self = m.userId === own?.userId;
        next.push({ ...m, state, checked: self || state === "Verified" });
      }
      if (alive) setRows(next);
    })();
    return () => {
      alive = false;
    };
  }, [contactTrust, groupsApi, id, ownIdentityStore]);

  const confirm = async () => {
    if (!id) return;
    setBusy(true);
    setError(null);
    try {
      const own = await ownIdentityStore.get();
      if (!own) throw new Error("This phone cannot confirm the group yet");
      const chosen = rows.filter((r) => r.checked);
      if (!chosen.some((r) => r.userId === own.userId)) throw new Error("You stay in the group");
      const signed = await signGenesis(
        {
          own,
          hardwareKeys,
          // A genesis starts a new chain → no local statements are needed.
          localOps: async () => [],
          deviceListStore,
          mikOf: async (userId) => {
            await peerDirectory.verifiedDevices(userId, { force: true });
            const row = await deviceListStore.latest(userId);
            if (!row) throw new Error("A member's device list could not be verified");
            return row.signed.list.mikPublic;
          },
        },
        id,
        chosen.map((r) => ({ userId: r.userId, role: r.role === "admin" ? "admin" : "member" })),
      );
      await groupsApi.confirmMembership(id, signed);
      await groupSyncService.syncGroup(id);
      router.back();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not confirm members");
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={[styles.root, { backgroundColor: colors.background }]}>
      <Stack.Screen options={{ title: "Confirm members" }} />
      <SafeAreaView style={styles.safe} edges={["bottom"]}>
        <ScrollView>
          <ThemedText style={styles.lead}>
            Check the people who belong in this group. Members who are not verified are highlighted and are left out unless you check them.
          </ThemedText>
          {rows.map((row) => {
            const warn = row.state !== "Verified";
            return (
              <ScalePressable
                key={row.userId}
                testID={`confirm-member-${row.username}`}
                onPress={() =>
                  setRows((cur) => cur.map((r) => (r.userId === row.userId ? { ...r, checked: !r.checked } : r)))
                }
                style={[styles.row, { borderColor: warn ? colors.error : colors.surfaceBorder, backgroundColor: warn ? colors.errorSurface : colors.surfaceElevated }]}
              >
                <ThemedText>
                  {row.checked ? "✓ " : "○ "}
                  {row.username}
                </ThemedText>
                <ThemedText testID={`confirm-state-${row.username}`} style={{ color: warn ? colors.error : colors.success, fontWeight: "700" }}>
                  {row.state}
                </ThemedText>
              </ScalePressable>
            );
          })}
          {error ? <ThemedText style={{ color: colors.error }}>{error}</ThemedText> : null}
          <ScalePressable testID="confirm-membership" disabled={busy} onPress={() => void confirm()} style={[styles.go, { backgroundColor: colors.primary }]}>
            <ThemedText style={{ color: colors.onPrimary, fontWeight: "700" }}>{busy ? "Confirming…" : "Confirm these members"}</ThemedText>
          </ScalePressable>
        </ScrollView>
      </SafeAreaView>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  safe: { flex: 1, padding: 16 },
  lead: { marginBottom: 12, lineHeight: 20 },
  row: { padding: 12, borderWidth: 1, borderRadius: 12, marginBottom: 8, flexDirection: "row", justifyContent: "space-between" },
  go: { marginTop: 12, padding: 14, borderRadius: 12, alignItems: "center" },
});
