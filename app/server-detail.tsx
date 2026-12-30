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

import { t } from "@/lib/i18n";
const errText = (e: unknown) => (friendlyErrorMessage(e, t("serverDetail.unknownError"), "server-detail"));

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
        <ThemedText>{error ?? t("common.loading")}</ThemedText>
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
    guard(t("serverDetail.replaceTitle"), () =>
      act(async () => {
        await services.profiles.acceptNewPin(profile.id, typed, seenPins);
        setNewPin("");
        if (active) pinStatus.setState({ block: null });
      }, t("serverDetail.newCodeSaved")),
    );

  const setLeaf = (leaf: boolean) => {
    if (!leaf) {
      guard(t("serverDetail.trustIssuer"), () => act(() => services.profiles.setPinMode(profile.id, "anchor")));
      return;
    }
    Alert.alert(t("serverDetail.ownCertTitle"), LEAF_MODE_WARNING, [
      { text: t("mesh.cancel"), style: "cancel" },
      { text: t("serverDetail.ownCertAction"), onPress: () => guard(t("serverDetail.ownCertAction"), () => act(() => services.profiles.setPinMode(profile.id, "leaf"))) },
    ]);
  };

  const remove = () =>
    Alert.alert(
      t("groupInfo.remove") + profile.displayName + "?",
      t("serverDetail.removeBody"),
      [
        { text: t("mesh.cancel"), style: "cancel" },
        {
          text: t("groupInfo.remove"),
          style: "destructive",
          onPress: () =>
            guard(t("serverDetail.removeServer"), () =>
              act(async () => {
                const r = await services.profiles.remove(profile.id);
                if (r.failures.length) Alert.alert(t("serverDetail.removedProblems"), t("serverDetail.erasePartial", { items: r.failures.join("; ") }));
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
        {active ? t("servers.inUse") : ""}
      </ThemedText>

      <Field label={t("serverDetail.name")} value={name} onChangeText={setName} testID="server-detail-name" />
      <SecondaryButton label={t("serverDetail.saveName")} testID="server-detail-rename" disabled={!name.trim() || name === profile.displayName} onPress={() => act(() => services.profiles.rename(profile.id, name), t("serverDetail.saved"))} />

      <View style={ui.card}>
        <ThemedText type="defaultSemiBold">{t("serverAdd.id")}</ThemedText>
        <ThemedText style={ui.mono} selectable testID="server-detail-id">
          {profile.serverId ?? t("serverDetail.notContacted")}
        </ThemedText>
        <ThemedText type="defaultSemiBold">{t("serverDetail.securityCodes")}</ThemedText>
        {profile.pins.length === 0 ? <ThemedText style={ui.warn}>{t("serverDetail.none")}</ThemedText> : null}
        {profile.pins.map((p) => (
          <View key={"m" + p.sha256}>
            <ThemedText style={ui.muted}>{t("serverDetail.pinLine", { label: p.label, source: p.source, retired: p.removeAfter ? t("serverDetail.retiredOn", { date: new Date(p.removeAfter).toLocaleDateString() }) : ""})}</ThemedText>
            <Fingerprint pin={p.sha256} />
          </View>
        ))}
        {profile.backupPins.map((p) => (
          <View key={"b" + p.sha256}>
            <ThemedText style={ui.muted}>
              {p.label} {t("serverDetail.backup")}{p.removeAfter ? t("serverDetail.retiredOn", { date: new Date(p.removeAfter).toLocaleDateString() }) : ""}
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
          <ThemedText style={{ flex: 1 }}>{t("serverDetail.ownCertInstead")}</ThemedText>
        </View>
      ) : null}

      <ThemedText type="defaultSemiBold">{t("serverDetail.replaceCode")}</ThemedText>
      <ThemedText style={ui.muted}>
        {t("serverDetail.replaceHelp")}
      </ThemedText>
      {seenPins.length ? (
        <ThemedText testID="server-detail-mismatch" style={ui.warn}>
          {t("serverDetail.lastRefused")}
        </ThemedText>
      ) : null}
      <Field label={t("serverDetail.newCode")} value={newPin} onChangeText={setNewPin} placeholder={t("serverAdd.adminPlaceholder")} multiline testID="server-detail-newpin" />
      <PrimaryButton label={t("serverDetail.saveNewCode")} testID="server-detail-newpin-save" disabled={!newPin.trim()} onPress={() => replacePin(newPin)} />
      <SecondaryButton label={t("serverDetail.scanNewCode")} testID="server-detail-newpin-scan" onPress={() => setScan(true)} />

      <View style={ui.card} testID="server-detail-witnesses">
        <ThemedText type="defaultSemiBold">{t("serverDetail.checkers")}</ThemedText>
        <ThemedText style={ui.muted}>
          {(profile.ktWitnessQuorum ?? 0) === 0
            ? t("serverDetail.noCheckers")
            : t("serverDetail.needsCheckers", { quorum: profile.ktWitnessQuorum ?? 0, total: (profile.ktWitnesses ?? []).length })}
        </ThemedText>
        {(profile.ktWitnesses ?? []).map((w) => (
          <ThemedText key={w.id} style={ui.mono}>
            {w.id}: {w.publicKey.slice(0, 20)}…
          </ThemedText>
        ))}
        {(profile.ktWitnessQuorum ?? 0) > 0 ? (
          <SecondaryButton
            label={t("serverDetail.dontUseCheckers")}
            testID="server-detail-witnesses-intranet"
            onPress={() =>
              Alert.alert(
                t("serverDetail.turnOffTitle"),
                t("serverDetail.turnOffBody"),
                [
                  { text: t("mesh.cancel"), style: "cancel" },
                  {
                    text: t("serverDetail.turnOff"),
                    onPress: () =>
                      guard(t("serverDetail.turnOffAction"), () =>
                        act(
                          () => services.profiles.acceptWitnessPolicy(profile.id, profile.ktWitnesses ?? [], 0),
                          t("serverDetail.turnedOff"),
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
          <SecondaryButton label={showCode ? t("serverDetail.hideCode") : t("serverDetail.showCode")} testID="server-detail-code-toggle" onPress={() => setShowCode(!showCode)} />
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
            label={t("servers.switch")}
            testID="server-detail-switch"
            onPress={() =>
              act(async () => {
                const restarted = await services.profiles.switchTo(profile.id);
                if (!restarted) Alert.alert(t("common.restartAppTitle"), t("servers.restartToUse", { name: profile.displayName }));
              })
            }
          />
          <PrimaryButton label={t("serverDetail.removeServer")} testID="server-detail-remove" danger onPress={remove} />
        </>
      ) : null}
      <QrScanModal
        visible={scan}
        title={t("serverDetail.scanNewCode")}
        onClose={() => setScan(false)}
        onCode={(text) => {
          setScan(false);
          try {
            const pin = pinFromScan(text);
            if (!pin) throw new Error(t("serverDetail.noSecurityCode"));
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
