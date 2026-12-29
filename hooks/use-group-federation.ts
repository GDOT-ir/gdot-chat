import { useEffect, useState } from "react";

import type { IGroupStore } from "@/lib/db/group-store";
import type { IFederatedServerTrustStore } from "@/lib/federation/federated-trust-store";
import { normalizeServerDomain } from "@/lib/federation/handle-parser";

export interface GroupFederationInfo {
  /** Remote group home server domain, or null when the group lives on the local server. */
  homeServerDomain: string | null;
  /** Unique sorted remote server domains seen across active group members. */
  remoteMemberDomains: string[];
  /** Optional prefix when displaying homeServerDomain in FederatedDomainBadge. */
  labelPrefix: string | undefined;
  /** Compact fallback label when the group is local-home but has federated members. */
  badgeLabel: string | null;
  /** Accessibility description for the group federation badge. */
  accessibilityLabel: string | undefined;
  /** True when the remote home server or any remote member server has KT quorum M=0. */
  unwitnessedWarning: boolean;
  /** True only while the first federation lookup for this group is unresolved. */
  loading?: boolean;
}

const EMPTY: GroupFederationInfo = {
  homeServerDomain: null,
  remoteMemberDomains: [],
  labelPrefix: undefined,
  badgeLabel: null,
  accessibilityLabel: undefined,
  unwitnessedWarning: false,
};

/**
 * Loads federation metadata for a group room from the local groupStore and
 * checks pinned KT witness quorums in federatedTrustStore (1:1 parity with ChatRoom).
 */
export function useGroupFederation(
  groupId: string,
  groupStore: Pick<IGroupStore, "getGroup" | "listMembers"> | null | undefined,
  federatedTrustStore?: Pick<IFederatedServerTrustStore, "get"> | null,
): GroupFederationInfo {
  const [info, setInfo] = useState<GroupFederationInfo>(EMPTY);
  const [settledGroupId, setSettledGroupId] = useState<string | null>(null);

  useEffect(() => {
    if (!groupId || !groupStore) return;
    let alive = true;
    void (async () => {
      try {
        const [group, members] = await Promise.all([
          typeof groupStore.getGroup === "function"
            ? groupStore.getGroup(groupId).catch(() => null)
            : Promise.resolve(null),
          typeof groupStore.listMembers === "function"
            ? groupStore.listMembers(groupId, true).catch(() => [])
            : Promise.resolve([]),
        ]);
        if (!alive) return;

        const homeServerDomain = normalizeServerDomain(group?.homeServerDomain ?? null);
        const domainSet = new Set<string>();
        for (const m of members ?? []) {
          const dom = normalizeServerDomain(m.serverDomain ?? null);
          if (dom) domainSet.add(dom);
        }
        const remoteMemberDomains = [...domainSet].sort();

        const domainsToCheck = new Set<string>(remoteMemberDomains);
        if (homeServerDomain) domainsToCheck.add(homeServerDomain);

        let unwitnessedWarning = false;
        if (federatedTrustStore && typeof federatedTrustStore.get === "function" && domainsToCheck.size > 0) {
          const pins = await Promise.all(
            [...domainsToCheck].map((d) => federatedTrustStore.get(d).catch(() => null)),
          );
          unwitnessedWarning = pins.some((pin) => pin != null && pin.ktWitnessQuorum === 0);
        }
        if (!alive) return;

        const hasRemoteMembers = remoteMemberDomains.length > 0;
        const badgeLabel = homeServerDomain
          ? null
          : hasRemoteMembers
            ? "Federated"
            : null;
        const labelPrefix = homeServerDomain ? "Home server" : undefined;
        const accessibilityLabel = homeServerDomain
          ? "Federated group hosted on " + homeServerDomain
          : hasRemoteMembers
            ? "Federated group with members on " + remoteMemberDomains.join(", ")
            : undefined;

        setSettledGroupId(groupId);
        setInfo({
          homeServerDomain,
          remoteMemberDomains,
          labelPrefix,
          badgeLabel,
          accessibilityLabel,
          unwitnessedWarning,
        });
      } catch {
        if (alive) {
          setInfo(EMPTY);
          setSettledGroupId(groupId);
        }
      }
    })();
    return () => {
      alive = false;
    };
  }, [groupId, groupStore, federatedTrustStore]);

  if (!groupId || !groupStore) return EMPTY;
  return settledGroupId === groupId ? info : { ...info, loading: true };
}
