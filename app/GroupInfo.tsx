import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import React, { useCallback, useEffect, useState } from "react";
import { FlashList } from "@shopify/flash-list";
import { StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { FederatedDomainBadge } from "@/components/federation/federated-domain-badge";
import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { useGroupFederation } from "@/hooks/use-group-federation";
import type { GroupMember } from "@/lib/api/groups-api";
import { normalizeServerDomain } from "@/lib/federation/handle-parser";
import type { ContactTrustStatus } from "@/lib/identity/contact-trust-service";
import { useAppServices } from "@/lib/services/app-services-context";
import { useColors } from "@/stores/theme-store";

function verificationLabel(status: ContactTrustStatus | undefined): "Verified" | "Not verified" | "Key changed" {
  if (!status) return "Not verified";
  if (status.mikChanged) return "Key changed";
  return status.verified ? "Verified" : "Not verified";
}

export default function GroupInfoScreen() {
  const { id, name } = useLocalSearchParams<{ id: string; name?: string }>();
  const { syncService, groupsApi, groupSyncService, contactTrust, groupStore, federatedTrustStore } = useAppServices();
  const groupFederation = useGroupFederation(id ?? "", groupStore, federatedTrustStore);
  const colors = useColors();
  const router = useRouter();
  const [members, setMembers] = useState<GroupMember[]>([]);
  const [trust, setTrust] = useState<Record<string, ContactTrustStatus>>({});
  const [memberDomains, setMemberDomains] = useState<Record<string, string>>({});
  /** Server-listed members this phone has no signed statement for (quarantined). */
  const [unauthorized, setUnauthorized] = useState<Set<string>>(new Set());
  /** Members whose current identity key is not the one the signed chain pinned (paused). */
  const [mismatched, setMismatched] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!id) return;
    try {
      const list = await groupsApi.listMembers(id);
      setMembers(list);
      const next: Record<string, ContactTrustStatus> = {};
      for (const m of list) {
        if (m.leftAt) continue;
        next[m.userId] = await contactTrust.status(m.userId);
      }
      setTrust(next);
      try {
        const local = await groupStore.listMembers(id, false);
        const domains: Record<string, string> = {};
        for (const m of local) {
          const dom = normalizeServerDomain(m.serverDomain ?? null);
          if (dom) domains[m.userId] = dom;
        }
        setMemberDomains(domains);
        setUnauthorized(new Set(local.filter((m) => m.authState === "quarantine").map((m) => m.userId)));
        setMismatched(new Set(local.filter((m) => m.mikMismatch).map((m) => m.userId)));
      } catch {
        setMemberDomains({});
        setUnauthorized(new Set());
        setMismatched(new Set());
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [groupsApi, contactTrust, groupStore, id]);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const list = await groupsApi.listMembers(id);
        if (!alive) return;
        setMembers(list);
        const next: Record<string, ContactTrustStatus> = {};
        for (const m of list) {
          if (m.leftAt) continue;
          next[m.userId] = await contactTrust.status(m.userId);
        }
        if (!alive) return;
        setTrust(next);
        try {
          const local = await groupStore.listMembers(id, false);
          if (!alive) return;
          const domains: Record<string, string> = {};
          for (const m of local) {
            const dom = normalizeServerDomain(m.serverDomain ?? null);
            if (dom) domains[m.userId] = dom;
          }
          setMemberDomains(domains);
          setUnauthorized(new Set(local.filter((m) => m.authState === "quarantine").map((m) => m.userId)));
          setMismatched(new Set(local.filter((m) => m.mikMismatch).map((m) => m.userId)));
        } catch {
          if (!alive) return;
          setMemberDomains({});
          setUnauthorized(new Set());
          setMismatched(new Set());
        }
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => {
      alive = false;
    };
  }, [groupsApi, contactTrust, groupStore, id]);

  return (
    <View style={[styles.root, { backgroundColor: colors.background }]}>
      <Stack.Screen options={{ title: name ? `${name} info` : "Group info" }} />
      <SafeAreaView style={styles.safe} edges={["bottom"]}>
        <FederatedDomainBadge
          serverDomain={groupFederation.homeServerDomain}
          labelPrefix={groupFederation.labelPrefix}
          label={groupFederation.badgeLabel}
          unwitnessedWarning={groupFederation.unwitnessedWarning}
          accessibilityLabel={groupFederation.accessibilityLabel}
          testID="group-info-federated-badge"
        />
        <ThemedText style={styles.heading}>Members</ThemedText>
        <FlashList
          testID="group-members-list"
          data={members.filter((m) => !m.leftAt)}
          keyExtractor={(m) => m.userId}
          renderItem={({ item }) => (
            <View
              style={[
                styles.row,
                {
                  backgroundColor: colors.surfaceElevated,
                  borderColor: colors.surfaceBorder,
                },
              ]}
            >
              <ScalePressable
                testID={`member-safety-${item.username}`}
                onPress={() => router.push({ pathname: "/safety-number", params: { peerUserId: item.userId } })}
              >
                <View style={styles.memberHeader}>
                  <ThemedText>
                    {item.username} · {item.role}
                  </ThemedText>
                  {(normalizeServerDomain(item.serverDomain ?? null) ?? memberDomains[item.userId]) ? (
                    <FederatedDomainBadge
                      serverDomain={normalizeServerDomain(item.serverDomain ?? null) ?? memberDomains[item.userId]}
                      compact
                      accessibilityLabel={item.username + " on server " + (normalizeServerDomain(item.serverDomain ?? null) ?? memberDomains[item.userId])}
                      testID={`member-federated-${item.username}`}
                    />
                  ) : null}
                </View>
                {unauthorized.has(item.userId) ? (
                  <ThemedText testID={`member-unauthorized-${item.username}`} style={{ color: colors.error, fontWeight: "700" }}>
                    Unauthorized member · not signed in by an admin · gets no messages
                  </ThemedText>
                ) : mismatched.has(item.userId) ? (
                  <ThemedText testID={`member-mik-changed-${item.username}`} style={{ color: colors.error, fontWeight: "700" }}>
                    Identity key changed · messages paused until you check the safety number
                  </ThemedText>
                ) : (
                  <ThemedText
                    testID={`member-verify-${item.username}`}
                    style={{ color: verificationLabel(trust[item.userId]) === "Verified" ? colors.success : colors.error, fontWeight: "700" }}
                  >
                    {verificationLabel(trust[item.userId])}
                  </ThemedText>
                )}
              </ScalePressable>
              {unauthorized.has(item.userId) ? null : <ScalePressable
                testID={`remove-member-${item.username}`}
                onPress={() => {
                  void (async () => {
                    setError(null);
                    try {
                      // Server (signed removal) first; on failure nothing is announced.
                      await groupsApi.removeMember(id!, item.userId);
                      try {
                        await syncService.sendGroupControl(id!, "removed", {
                          subjectUserId: item.userId,
                        });
                      } catch {
                        // best-effort notice; members also see the signed removal on sync
                      }
                      // Server-truth sync marks them left locally and rotates our key.
                      void groupSyncService?.syncGroup(id!).catch(() => undefined);
                      await refresh();
                    } catch (e) {
                      setError(e instanceof Error ? e.message : String(e));
                    }
                  })();
                }}
              >
                <ThemedText style={{ color: colors.error }}>Remove</ThemedText>
              </ScalePressable>}
            </View>
          )}
        />
        {error ? (
          <ThemedText style={{ color: colors.error }}>{error}</ThemedText>
        ) : null}
        <ScalePressable
          testID="leave-group"
          onPress={() => {
            void (async () => {
              setError(null);
              try {
                // Server (signed leave) first; on failure nothing is announced. After leaving we can
                // no longer post to the group, so the remaining members write "… left the group"
                // themselves from the signed leave statement (GroupSyncService.onMembersLeft).
                await groupsApi.leave(id!);
              } catch (e) {
                // e.g. the members are not confirmed yet → stay here and say why.
                setError(e instanceof Error ? e.message : String(e));
                return;
              }
              void groupSyncService?.syncGroup(id!).catch(() => undefined);
              router.replace("/(tabs)/chats");
            })();
          }}
          style={[styles.leave, { borderColor: colors.error }]}
        >
          <ThemedText style={{ color: colors.error, fontWeight: "700" }}>
            Leave group
          </ThemedText>
        </ScalePressable>
      </SafeAreaView>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  safe: { flex: 1, padding: 16, gap: 12 },
  heading: { fontSize: 18, fontWeight: "700" },
  memberHeader: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 },
  row: {
    flexDirection: "row",
    justifyContent: "space-between",
    padding: 12,
    borderRadius: 12,
    borderWidth: 1,
    marginBottom: 8,
  },
  leave: {
    borderWidth: 1,
    borderRadius: 12,
    padding: 14,
    alignItems: "center",
  },
});
