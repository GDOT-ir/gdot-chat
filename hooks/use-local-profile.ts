import { useFocusEffect } from "@react-navigation/native";
import { useCallback, useEffect, useRef, useLayoutEffect, useState } from "react";

import {
  displayNameFromUsername,
  formatMemberSince,
  formatUsernameAt,
  usernameToInitials,
} from "@/lib/profile/display";
import { useAppLock } from "@/lib/providers/app-lock-provider";
import { useAppServices } from "@/lib/services/app-services-context";
import { useAuthStore } from "@/stores/auth-store";

import { useProfilePrefs } from "./use-profile-prefs";

export type LocalProfileView = {
  username: string;
  displayName: string;
  usernameAt: string;
  initials: string;
  userId: string;
  deviceId: string;
  registrationId: number | null;
  memberSince: string;
  conversationCount: number;
  bio: string;
  phoneE164: string;
  birthday: string;
  loading: boolean;
};

const EMPTY_VIEW: LocalProfileView = {
  username: "",
  displayName: "",
  usernameAt: "@—",
  initials: "?",
  userId: "",
  deviceId: "",
  registrationId: null,
  memberSince: "—",
  conversationCount: 0,
  bio: "",
  phoneE164: "",
  birthday: "",
  loading: true,
};

/**
 * The profile shown on the Profile tab. It lives in React state only (no disk or module-level
 * cache) and is wiped the moment the app locks, signs out or the DB closes. While unlocked, coming
 * back to the tab keeps showing what is already loaded and refreshes quietly in the background
 * instead of blanking to a spinner.
 */
export function useLocalProfile(): LocalProfileView {
  const { identityStore, conversationStore, authStore } = useAppServices();
  const { isUnlocked, dbReady } = useAppLock();
  const active = isUnlocked && dbReady;
  const prefs = useProfilePrefs();
  const legacyUser = useAuthStore((s) => s.user);
  const [view, setView] = useState<LocalProfileView>(EMPTY_VIEW);
  /** Bumped on every lock / unlock change: a read that started before it is discarded. */
  const epochRef = useRef(0);
  const activeRef = useRef(active);
  useLayoutEffect(() => {
    activeRef.current = active;
  }, [active]);

  useEffect(() => {
    epochRef.current += 1;
  }, [active]);

  const legacyMethod = legacyUser?.method;
  const legacyIdentifier = legacyUser?.identifier;

  const reload = useCallback(async () => {
    if (!activeRef.current) return;
    const epoch = epochRef.current;
    const isStale = () => epoch !== epochRef.current || !activeRef.current;
    try {
      const [identity, conversationCount, authUserId, authDeviceId] =
        await Promise.all([
          identityStore.getLocalIdentity(),
          conversationStore.count(),
          authStore.getUserId(),
          authStore.getDeviceId(),
        ]);
      if (isStale()) return;

      const username = identity?.username ?? "";
      const displayName =
        prefs.displayName.trim() || displayNameFromUsername(username);
      const notSet = "Not set";
      const legacyPhone =
        legacyMethod === "phone" && legacyIdentifier
          ? legacyIdentifier
          : "";

      setView({
        username,
        displayName: displayName || "User",
        usernameAt: formatUsernameAt(username),
        initials: usernameToInitials(
          prefs.displayName.trim() || username || "?",
        ),
        userId: identity?.userId ?? authUserId ?? "",
        deviceId: identity?.deviceId ?? authDeviceId ?? "",
        registrationId: identity?.registrationId ?? null,
        memberSince: formatMemberSince(identity?.createdAt),
        conversationCount,
        bio: prefs.bio.trim() || notSet,
        phoneE164: prefs.phoneE164.trim() || legacyPhone || notSet,
        birthday: prefs.birthday.trim() || notSet,
        loading: false,
      });
    } catch {
      if (isStale()) return;
      setView((prev) => (prev.loading ? { ...prev, loading: false } : prev));
    }
  }, [
    identityStore,
    conversationStore,
    authStore,
    prefs.displayName,
    prefs.bio,
    prefs.phoneE164,
    prefs.birthday,
    legacyIdentifier,
    legacyMethod,
  ]);

  useFocusEffect(
    useCallback(() => {
      // No `loading: true` here: an already loaded view stays on screen while this refreshes.
      void reload();
    }, [reload]),
  );

  // Never expose a previous session's data, not even for the render before the effect wipes it.
  return active ? view : EMPTY_VIEW;
}
