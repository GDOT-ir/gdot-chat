/**
 * Phase 3 round 4 — on a full-screen block (update required by this server, build not configured
 * for it) the other servers stay reachable: the gate is per server profile.
 */
import React, { useState } from "react";
import { View } from "react-native";

import { SecondaryButton, useServerUi } from "@/components/servers/server-ui";
import { ThemedText } from "@/components/themed-text";
import { activeProfileId, profileRegistry } from "@/lib/servers/active-profile";
import type { ServerProfile } from "@/lib/servers/profile-types";
import { restartApp } from "@/lib/servers/runtime";
import { friendlyErrorMessage } from "@/lib/ui/friendly-error";

import { t } from "@/lib/i18n";
export function ProfileEscape() {
  const ui = useServerUi();
  const [others] = useState<ServerProfile[]>(() => {
    try {
      const r = profileRegistry();
      const me = activeProfileId();
      return r.list(r.readSync()).filter((p) => p.id !== me);
    } catch {
      return [];
    }
  });
  const [note, setNote] = useState<string | null>(null);
  if (others.length === 0) return null;
  return (
    <View style={{ gap: 10, marginTop: 12 }} testID="profile-escape">
      <ThemedText style={[ui.muted, { textAlign: "center" }]}>{t("servers.othersWork")}</ThemedText>
      {others.map((p) => (
        <SecondaryButton
          key={p.id}
          label={t("servers.switchTo", { server: p.displayName })}
          testID={"profile-escape-" + p.id}
          onPress={() =>
            void profileRegistry()
              .setActive(p.id)
              .then(() => {
                if (!restartApp()) setNote(t("common.restartAppBodyShort"));
              })
              .catch((e: unknown) => setNote(friendlyErrorMessage(e, t("servers.switchFailed"), "profile-escape")))
          }
        />
      ))}
      {note ? <ThemedText style={{ textAlign: "center" }}>{note}</ThemedText> : null}
    </View>
  );
}
