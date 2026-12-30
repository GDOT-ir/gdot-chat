import { listDrawDistance, useLighterMode } from "@/lib/ui/lighter-mode";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import React, { useCallback, useEffect, useState } from "react";
import { FlashList } from "@shopify/flash-list";
import { StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { FederatedDomainBadge } from "@/components/federation/federated-domain-badge";
import { PeerAvatar } from "@/components/peer-avatar";
import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { useGroupFederation } from "@/hooks/use-group-federation";
import { onGroupStateChanged } from "@/lib/chat/group-state-bus";
import { resolveGroupMemberDisplay, type ResolvedGroupMemberDisplay } from "@/lib/session/group-member-display";
import type { GroupMember } from "@/lib/api/groups-api";
import { normalizeServerDomain } from "@/lib/federation/handle-parser";
import type { ContactTrustStatus } from "@/lib/identity/contact-trust-service";
import { useAppServices } from "@/lib/services/app-services-context";
import { useColors } from "@/stores/theme-store";
import { friendlyErrorMessage } from "@/lib/ui/friendly-error";

import { t, ltrIsolate } from "@/lib/i18n";
function verificationLabel(status: ContactTrustStatus | undefined): string {
  if (!status) return t("common.notVerified");
  if (status.mikChanged) return t("common.keyChanged");
  return status.verified ? t("common.verified") : t("common.notVerified");
}

export default function GroupInfoScreen() {
  const { lighterInterface } = useLighterMode();
  const { id, name } = useLocalSearchParams<{ id: string; name?: string }>();
  const { authStore, syncService, groupsApi, groupSyncService, contactTrust, groupStore, conversationStore, federatedTrustStore, groupMemberKtVerifier } = useAppServices();
  const groupFederation = useGroupFederation(id ?? "", groupStore, federatedTrustStore);
  const colors = useColors();
  const router = useRouter();
  const [members, setMembers] = useState<GroupMember[]>([]);
  const [trust, setTrust] = useState<Record<string, ContactTrustStatus>>({});
  const [memberDomains, setMemberDomains] = useState<Record<string, string>>({});
  const [memberDisplays, setMemberDisplays] = useState<Record<string, ResolvedGroupMemberDisplay>>({});
  const [localTitle, setLocalTitle] = useState<string | null>(null);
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
        const g = await (typeof groupStore?.getGroup === "function" ? groupStore.getGroup(id) : Promise.resolve(null)).catch(() => null);
        setLocalTitle(g?.title ?? null);
        const local = await groupStore.listMembers(id, false);
        const convs = (await conversationStore?.listAll?.().catch(() => [])) ?? [];
        const convMap = new Map(convs.map((c) => [c.peerUserId, c.peerUsername]));
        const domains: Record<string, string> = {};
        const displays: Record<string, ResolvedGroupMemberDisplay> = {};
        for (const m of local) {
          const dom = normalizeServerDomain(m.serverDomain ?? null);
          if (dom) domains[m.userId] = dom;
          displays[m.userId] = resolveGroupMemberDisplay({
            userId: m.userId,
            memberUsername: m.username,
            usernameSource: m.usernameSource,
            serverDomain: m.serverDomain,
            local1to1Username: convMap.get(m.userId),
          });
        }
        setMemberDomains(domains);
        setMemberDisplays(displays);
        setUnauthorized(new Set(local.filter((m) => m.authState === "quarantine").map((m) => m.userId)));
        setMismatched(new Set(local.filter((m) => m.mikMismatch).map((m) => m.userId)));
        void groupMemberKtVerifier?.verifyMembers(id, local).catch(() => undefined);
      } catch {
        setMemberDomains({});
        setMemberDisplays({});
        setUnauthorized(new Set());
        setMismatched(new Set());
      }
    } catch (e) {
      setError(friendlyErrorMessage(e, t("common.somethingWrong"), "GroupInfo"));
    }
  }, [groupsApi, contactTrust, groupStore, conversationStore, groupMemberKtVerifier, id]);

  useEffect(() => {
    if (!id) return;
    return onGroupStateChanged((gid) => {
      if (gid === id) void refresh();
    });
  }, [id, refresh]);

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
          const g = await (typeof groupStore?.getGroup === "function" ? groupStore.getGroup(id) : Promise.resolve(null)).catch(() => null);
          if (alive) setLocalTitle(g?.title ?? null);
          const local = await groupStore.listMembers(id, false);
          const convs = (await conversationStore?.listAll?.().catch(() => [])) ?? [];
          const convMap = new Map(convs.map((c) => [c.peerUserId, c.peerUsername]));
          if (!alive) return;
          const domains: Record<string, string> = {};
          const displays: Record<string, ResolvedGroupMemberDisplay> = {};
          for (const m of local) {
            const dom = normalizeServerDomain(m.serverDomain ?? null);
            if (dom) domains[m.userId] = dom;
            displays[m.userId] = resolveGroupMemberDisplay({
              userId: m.userId,
              memberUsername: m.username,
              usernameSource: m.usernameSource,
              serverDomain: m.serverDomain,
              local1to1Username: convMap.get(m.userId),
            });
          }
          setMemberDomains(domains);
          setMemberDisplays(displays);
          setUnauthorized(new Set(local.filter((m) => m.authState === "quarantine").map((m) => m.userId)));
          setMismatched(new Set(local.filter((m) => m.mikMismatch).map((m) => m.userId)));
          void groupMemberKtVerifier?.verifyMembers(id, local).catch(() => undefined);
        } catch {
          if (!alive) return;
          setMemberDomains({});
          setMemberDisplays({});
          setUnauthorized(new Set());
          setMismatched(new Set());
        }
      } catch (e) {
        if (alive) setError(friendlyErrorMessage(e, t("common.somethingWrong"), "GroupInfo"));
      }
    })();
    return () => {
      alive = false;
    };
  }, [groupsApi, contactTrust, groupStore, conversationStore, groupMemberKtVerifier, id]);

  return (
    <View style={[styles.root, { backgroundColor: colors.background }]}>
      <Stack.Screen options={{ title: (localTitle || name) ? t("groupInfo.titleNamed", { name: localTitle || name || "" }) : t("groupInfo.title") }} />
      <SafeAreaView style={styles.safe} edges={["bottom"]}>
        <FederatedDomainBadge
          serverDomain={groupFederation.homeServerDomain}
          labelPrefix={groupFederation.labelPrefix}
          label={groupFederation.badgeLabel}
          unwitnessedWarning={groupFederation.unwitnessedWarning}
          accessibilityLabel={groupFederation.accessibilityLabel}
          testID="group-info-federated-badge"
        />
        <ThemedText style={styles.heading}>{t("groupInfo.members")}</ThemedText>
        <FlashList
          drawDistance={listDrawDistance(lighterInterface)}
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
                onPress={() => {
                  void Promise.resolve(authStore?.getUserId?.()).then((me) => {
                    if (me && item.userId.toLowerCase() === me.toLowerCase()) return;
                    router.push({ pathname: "/safety-number", params: { peerUserId: item.userId } });
                  });
                }}
              >
                <View style={styles.memberHeader}>
                  <PeerAvatar
                    testID={`group-member-avatar-${item.userId}`}
                    userId={item.userId}
                    fallbackLabel={memberDisplays[item.userId]?.label ?? item.username}
                    size={32}
                  />
                  <ThemedText testID={`member-label-${item.userId}`}>
                    {memberDisplays[item.userId]?.label ?? item.username} · {item.role}
                  </ThemedText>
                  {(normalizeServerDomain(item.serverDomain ?? null) ?? memberDomains[item.userId]) ? (
                    <FederatedDomainBadge
                      serverDomain={normalizeServerDomain(item.serverDomain ?? null) ?? memberDomains[item.userId]}
                      compact
                      accessibilityLabel={t("groupInfo.onServer", { name: memberDisplays[item.userId]?.label ?? item.username, domain: ltrIsolate(normalizeServerDomain(item.serverDomain ?? null) ?? memberDomains[item.userId]) })}
                      testID={`member-federated-${item.username}`}
                    />
                  ) : null}
                </View>
                {memberDisplays[item.userId]?.ktFailed ? (
                  <ThemedText
                    testID={`member-kt-failed-${item.userId}`}
                    style={[styles.ktWarn, { color: colors.warning, backgroundColor: colors.warningSurface, borderColor: colors.warningBorder }]}
                  >
                    {t("groupInfo.nameNotConfirmed")}
                  </ThemedText>
                ) : null}
                {unauthorized.has(item.userId) ? (
                  <ThemedText testID={`member-unauthorized-${item.username}`} style={{ color: colors.error, fontWeight: "700" }}>
                    {t("groupInfo.notApproved")}
                  </ThemedText>
                ) : mismatched.has(item.userId) ? (
                  <ThemedText testID={`member-mik-changed-${item.username}`} style={{ color: colors.error, fontWeight: "700" }}>
                    {t("groupInfo.keyChangedPaused")}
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
                      setError(friendlyErrorMessage(e, t("common.somethingWrong"), "GroupInfo"));
                    }
                  })();
                }}
              >
                <ThemedText style={{ color: colors.error }}>{t("groupInfo.remove")}</ThemedText>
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
                setError(friendlyErrorMessage(e, t("common.somethingWrong"), "GroupInfo"));
                return;
              }
              void groupSyncService?.syncGroup(id!).catch(() => undefined);
              router.replace("/(tabs)/chats");
            })();
          }}
          style={[styles.leave, { borderColor: colors.error }]}
          contentStyle={{ alignItems: "center" }}
        >
          <ThemedText style={{ color: colors.error, fontWeight: "700" }}>
            {t("groupInfo.leave")}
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
  ktWarn: { marginTop: 4, alignSelf: "flex-start", paddingHorizontal: 8, paddingVertical: 2, borderRadius: 6, borderWidth: 1, fontSize: 12, fontWeight: "600" },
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
