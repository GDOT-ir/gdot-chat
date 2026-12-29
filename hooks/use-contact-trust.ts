/**
 * Step 9: a contact's trust status (MIK safety number, verified, strict, identity changed,
 * device counts, unseen alerts), kept fresh by identity alerts and device-list changes.
 */
import { useCallback, useEffect, useRef, useMemo, useState } from "react";

import type { ContactTrustStatus } from "@/lib/identity/contact-trust-service";
import type { IdentityAlert } from "@/lib/identity/identity-alerts";
import { useAppServices } from "@/lib/services/app-services-context";

export function useContactTrust(userId: string | null | undefined) {
  const { contactTrust, identityAlerts, peerDirectory } = useAppServices();
  const [status, setStatus] = useState<ContactTrustStatus | null>(null);
  const [settledUserId, setSettledUserId] = useState<string | null>(null);
  const alive = useRef(true);

  const reload = useCallback(async () => {
    if (!userId) return;
    try {
      const s = await contactTrust.status(userId);
      if (alive.current) setStatus(s);
    } catch {
      // Offline / locked: keep what we showed last.
    }
  }, [contactTrust, userId]);

  useEffect(() => {
    alive.current = true;
    const load = async () => {
      if (!userId) return;
      try {
        const s = await contactTrust.status(userId);
        if (alive.current) setStatus(s);
      } catch {
        // Offline / locked: keep what we showed last.
      } finally {
        if (alive.current) setSettledUserId(userId);
      }
    };
    void load();
    const offAlerts = identityAlerts.subscribe((a) => {
      if (!a || a.userId === userId) void load();
    });
    const offDir = peerDirectory.subscribe((u) => {
      if (u === userId) void load();
    });
    return () => {
      alive.current = false;
      offAlerts();
      offDir();
    };
  }, [contactTrust, identityAlerts, peerDirectory, userId]);

  return { status, reload, loading: Boolean(userId && settledUserId !== userId) };
}

/** Unseen identity alerts for several users (group members), refreshed on every alert change. */
export function useUnseenIdentityAlerts(userIds: string[]) {
  const { identityAlerts } = useAppServices();
  const key = [...userIds].sort().join(",");
  const read = useCallback(() => {
    const out: Record<string, IdentityAlert[]> = {};
    for (const id of key ? key.split(",") : []) {
      const list = identityAlerts.unseenFor(id);
      if (list.length > 0) out[id] = list;
    }
    return out;
  }, [identityAlerts, key]);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    return identityAlerts.subscribe(() => setVersion((v) => v + 1));
  }, [identityAlerts]);
  return useMemo(() => {
    void version;
    return read();
  }, [read, version]);
}
