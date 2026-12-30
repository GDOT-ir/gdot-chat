/**
 * Phase 3 round 4 — one server profile: its address, id and pins; rename; leaf pinning (opt-in,
 * decision 7); replace a pin after a mismatch (typed or scanned only, decision 8); share its code;
 * switch to it; remove it (erases everything this phone stored for it).
 */
import { useColors } from "@/stores/theme-store";
import { type Href, useLocalSearchParams, useRouter, useFocusEffect } from "expo-router";
import React, { useCallback, useState } from "react";
import { Alert, ScrollView, Switch, View } from "react-native";
import QRCode from "react-native-qrcode-svg";
import { useStore } from "zustand";

import { ServerLegalLinks } from "@/components/servers/server-legal-links";
import { Field, Fingerprint, PrimaryButton, QrScanModal, SecondaryButton, useServerUi, usePinGuard } from "@/components/servers/server-ui";
import { FederationStatusCard } from "@/components/federation/federation-status-card";
import { ThemedText } from "@/components/themed-text";
import { pinStatus } from "@/lib/servers/pin-status";
import { hostPortOf, type ServerProfile } from "@/lib/servers/profile-types";
import { encodeServerQr } from "@/lib/servers/server-qr";
import { LEAF_MODE_WARNING, pinFromScan, trustLabel } from "@/lib/servers/server-ui-text";
import { useAppServices } from "@/lib/services/app-services-context";
import { friendlyErrorMessage } from "@/lib/ui/friendly-error";

const errText = (e: unknown) => (friendlyErrorMessage(e, "Unknown error", "server-detail"));

export default function ServerDetailScreen() {
  const colors = useColors();
  const ui = useServerUi();
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const services = useAppServices();
  const block = useStore(pinStatus, (s) => s.block);
  const { guard, prompt } = usePinGuard();
  const [profile, setProfile] = useState<ServerProfile | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [newPin, setNewPin] = useState("");
  const [scan, setScan] = useState(false);
  const [showCode, setShowCode] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(() => {
    services.profiles
      .list()
      .then((r) => {
        const p = r.profiles.find((x) => x.id === id) ?? null;
        setProfile(p);
        setActiveId(r.activeId);
        if (p) setName(p.displayName);
      })
      .catch((e: unknown) => setError(errText(e)));
  }, [services, id]);
  useFocusEffect(load);

  if (!profile) {
    return (
      <View style={ui.container}>
        <ThemedText>{error ?? "Loading…"}</ThemedText>
      </View>
    );
  }
  const active = profile.id === activeId;
  let host = "";
  try {
    host = hostPortOf(profile.baseUrl).host;
  } catch {
    host = "";
  }
  const seenPins = block?.code === "PIN_MISMATCH" && block.mismatch.host === host ? block.mismatch.seenPins : [];

  const act = (fn: () => Promise<unknown>, done?: string) => {
    setError(null);
    setNotice(null);
    fn()
      .then(() => {
        if (done) setNotice(done);
        load();
      })
      .catch((e: unknown) => setError(errText(e)));
  };

  const replacePin = (typed: string) =>
    guard("Replace the server's security code", () =>
      act(async () => {
        await services.profiles.acceptNewPin(profile.id, typed, seenPins);
        setNewPin("");
        if (active) pinStatus.setState({ block: null });
      }, "The new security code is saved."),
    );

  const setLeaf = (leaf: boolean) => {
    if (!leaf) {
      guard("Trust the certificate issuer", () => act(() => services.profiles.setPinMode(profile.id, "anchor")));
      return;
    }
    Alert.alert("Trust only the server's own certificate?", LEAF_MODE_WARNING, [
      { text: "Cancel", style: "cancel" },
      { text: "Trust only the server's own certificate", onPress: () => guard("Trust only the server's own certificate", () => act(() => services.profiles.setPinMode(profile.id, "leaf"))) },
    ]);
  };

  const remove = () =>
    Alert.alert(
      "Remove " + profile.displayName + "?",
      "Everything this phone stored for this server — its chats, keys and media — is erased. Your account on the server stays; you can link this phone again later.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Remove",
          style: "destructive",
          onPress: () =>
            guard("Remove this server", () =>
              act(async () => {
                const r = await services.profiles.remove(profile.id);
                if (r.failures.length) Alert.alert("Removed, with problems", "Some data could not be erased: " + r.failures.join("; "));
                router.replace("/servers" as Href);
              }),
            ),
        },
      ],
    );

  const serverCode = profile.baseUrl.startsWith("https://") && profile.pins.length
    ? encodeServerQr({
        baseUrl: profile.baseUrl,
        name: profile.displayName,
        pins: profile.pins.map((p) => p.sha256),
        backupPins: profile.backupPins.map((p) => p.sha256),
        pinMode: profile.pinMode,
        ktPublicKey: profile.ktPublicKey,
        loginOrigin: profile.loginOrigin,
        serverId: profile.serverId,
      })
    : null;

  return (
    <ScrollView contentContainerStyle={ui.container} testID="server-detail-screen">
      <ThemedText type="subtitle">{profile.displayName}</ThemedText>
      <ThemedText style={ui.muted}>{profile.baseUrl}</ThemedText>
      <ThemedText testID="server-detail-trust" style={profile.trustMode === "pinned" ? ui.muted : ui.warn}>
        {trustLabel(profile)}
        {active ? " · in use" : ""}
      </ThemedText>

      <Field label="Name" value={name} onChangeText={setName} testID="server-detail-name" />
      <SecondaryButton label="Save name" testID="server-detail-rename" disabled={!name.trim() || name === profile.displayName} onPress={() => act(() => services.profiles.rename(profile.id, name), "Saved.")} />

      <View style={ui.card}>
        <ThemedText type="defaultSemiBold">Server ID</ThemedText>
        <ThemedText style={ui.mono} selectable testID="server-detail-id">
          {profile.serverId ?? "Not contacted yet"}
        </ThemedText>
        <ThemedText type="defaultSemiBold">Security codes</ThemedText>
        {profile.pins.length === 0 ? <ThemedText style={ui.warn}>None.</ThemedText> : null}
        {profile.pins.map((p) => (
          <View key={"m" + p.sha256}>
            <ThemedText style={ui.muted}>
              {p.label} ({p.source}){p.removeAfter ? " · retired " + new Date(p.removeAfter).toLocaleDateString() : ""}
            </ThemedText>
            <Fingerprint pin={p.sha256} />
          </View>
        ))}
        {profile.backupPins.map((p) => (
          <View key={"b" + p.sha256}>
            <ThemedText style={ui.muted}>
              {p.label} (backup){p.removeAfter ? " · retired " + new Date(p.removeAfter).toLocaleDateString() : ""}
            </ThemedText>
            <Fingerprint pin={p.sha256} />
          </View>
        ))}
      </View>

      <ServerLegalLinks
        privacyPolicyUrl={profile.privacyPolicyUrl}
        termsUrl={profile.termsUrl}
        operatorContact={profile.operatorContact}
        testIDPrefix="server-detail-legal"
      />

      {profile.baseUrl.startsWith("https://") ? (
        <View style={ui.row}>
          <Switch testID="server-detail-leaf" value={profile.pinMode === "leaf"} onValueChange={setLeaf} />
          <ThemedText style={{ flex: 1 }}>Trust only the server’s own certificate instead of its issuer</ThemedText>
        </View>
      ) : null}

      <ThemedText type="defaultSemiBold">Replace the security code</ThemedText>
      <ThemedText style={ui.muted}>
        Only when the server’s admin gave you a new security code. Type it or scan it; the app never accepts a new code from the server itself.
      </ThemedText>
      {seenPins.length ? (
        <ThemedText testID="server-detail-mismatch" style={ui.warn}>
          The last connection was refused: the server’s certificate did not match.
        </ThemedText>
      ) : null}
      <Field label="New security code" value={newPin} onChangeText={setNewPin} placeholder="Code from the admin" multiline testID="server-detail-newpin" />
      <PrimaryButton label="Save the new security code" testID="server-detail-newpin-save" disabled={!newPin.trim()} onPress={() => replacePin(newPin)} />
      <SecondaryButton label="Scan the new security code" testID="server-detail-newpin-scan" onPress={() => setScan(true)} />

      <View style={ui.card} testID="server-detail-witnesses">
        <ThemedText type="defaultSemiBold">Independent checkers</ThemedText>
        <ThemedText style={ui.muted}>
          {(profile.ktWitnessQuorum ?? 0) === 0
            ? "Your server has no independent checkers (private-network mode)."
            : "Needs " + profile.ktWitnessQuorum + " of " + (profile.ktWitnesses ?? []).length + " independent checkers."}
        </ThemedText>
        {(profile.ktWitnesses ?? []).map((w) => (
          <ThemedText key={w.id} style={ui.mono}>
            {w.id}: {w.publicKey.slice(0, 20)}…
          </ThemedText>
        ))}
        {(profile.ktWitnessQuorum ?? 0) > 0 ? (
          <SecondaryButton
            label="Don't use independent checkers (private network only)"
            testID="server-detail-witnesses-intranet"
            onPress={() =>
              Alert.alert(
                "Turn off independent checkers?",
                "Only for a private server run by one person or organisation. Without checkers, a server that shows different account lists to different people is harder to catch.",
                [
                  { text: "Cancel", style: "cancel" },
                  {
                    text: "Turn off",
                    onPress: () =>
                      guard("Turn off independent checkers", () =>
                        act(
                          () => services.profiles.acceptWitnessPolicy(profile.id, profile.ktWitnesses ?? [], 0),
                          "Independent checkers turned off.",
                        ),
                      ),
                  },
                ],
              )
            }
          />
        ) : null}
      </View>

      {serverCode ? (
        <>
          <SecondaryButton label={showCode ? "Hide server code" : "Show server code"} testID="server-detail-code-toggle" onPress={() => setShowCode(!showCode)} />
          {showCode ? (
            <View style={[ui.card, { alignItems: "center" }]} testID="server-detail-code">
              <View style={{ backgroundColor: colors.qrBackground, padding: 12 }}>
                <QRCode value={serverCode} size={220} />
              </View>
              <ThemedText style={ui.mono} selectable>
                {serverCode}
              </ThemedText>
            </View>
          ) : null}
        </>
      ) : null}

      {error ? (
        <ThemedText testID="server-detail-error" style={ui.error}>
          {error}
        </ThemedText>
      ) : null}
      {notice ? <ThemedText testID="server-detail-notice">{notice}</ThemedText> : null}

      {!active ? (
        <>
          <PrimaryButton
            label="Switch to this server"
            testID="server-detail-switch"
            onPress={() =>
              act(async () => {
                const restarted = await services.profiles.switchTo(profile.id);
                if (!restarted) Alert.alert("Restart the app", "Close the app completely and open it again to use " + profile.displayName + ".");
              })
            }
          />
          <PrimaryButton label="Remove this server" testID="server-detail-remove" danger onPress={remove} />
        </>
      ) : null}
      <QrScanModal
        visible={scan}
        title="Scan the new security code"
        onClose={() => setScan(false)}
        onCode={(text) => {
          setScan(false);
          try {
            const pin = pinFromScan(text);
            if (!pin) throw new Error("This code has no server security code.");
            replacePin(pin);
          } catch (e) {
            setError(errText(e));
          }
        }}
      />
      {prompt}
          {active ? <FederationStatusCard /> : null}
    </ScrollView>
  );
}
