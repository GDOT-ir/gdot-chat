/**
 * Step 11: full-screen blocking states (lib/app-gate). Rendered over the whole app:
 *  - the server refused this version (426) → "Update required";
 *  - a release build without the pinned key-transparency key → "This build is not configured".
 * Nothing else is usable while a gate is up (no chat could be trusted / reach the server).
 */
import React, { useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";

import { ProfileEscape } from "@/components/servers/profile-escape";
import { ThemedText } from "@/components/themed-text";
import { checkKtKeyConfigured, getAppGateState, subscribeAppGate, type AppGateState } from "@/lib/app-gate/app-gate";
import { CLIENT_VERSION } from "@/lib/config";
import { activeProfile } from "@/lib/servers/active-profile";

export function AppGate({ ktPublicKeyBase64, isDev, children }: { ktPublicKeyBase64: string | null; isDev: boolean; children: React.ReactNode }) {
  const [state, setState] = useState<AppGateState>(() => checkKtKeyConfigured(ktPublicKeyBase64, isDev));
  useEffect(() => {
    const unsub = subscribeAppGate(setState);
    setState(getAppGateState());
    return unsub;
  }, []);

  if (state.kind === "OK") return <>{children}</>;
  return (
    <View style={styles.container} testID={state.kind === "UPGRADE_REQUIRED" ? "app-gate-upgrade" : "app-gate-kt-missing"}>
      {state.kind === "UPGRADE_REQUIRED" ? (
        <>
          <ThemedText type="title" style={styles.title}>
            Update required
          </ThemedText>
          <ThemedText style={styles.body}>
            {`This version of the app (${CLIENT_VERSION}) is no longer supported by the server ${activeProfile().displayName}${
              state.minVersion ? ` — version ${state.minVersion} or newer is needed` : ""
            }. Install the latest version to keep chatting. Your messages stay on this phone.`}
          </ThemedText>
        </>
      ) : (
        <>
          <ThemedText type="title" style={styles.title}>
            This build is not configured
          </ThemedText>
          <ThemedText style={styles.body}>
            This build has no key-transparency key, so it cannot check that the server shows everyone the same devices.
            It will not run. Install an official build.
          </ThemedText>
        </>
      )}
      {/* Round 4: the block is per server — the other servers on this phone stay usable. */}
      <ProfileEscape />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, padding: 32, justifyContent: "center", gap: 16 },
  title: { textAlign: "center" },
  body: { textAlign: "center", opacity: 0.8 },
});
