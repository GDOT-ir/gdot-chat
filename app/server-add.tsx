/**
 * Phase 3 round 4 — add a server: scan its code (address + pins), or type the address and its pin.
 * Without a pin the app reads the server's certificate chain and shows its fingerprint, which the
 * user compares with the one the server's admin published before trusting it. The server is then
 * contacted once — with the pin enforced — to learn its id and name before it is saved.
 */
import { useColors } from "@/stores/theme-store";
import { type Href, useRouter } from "expo-router";
import React, { useState } from "react";
import { Alert, ScrollView, Switch, View } from "react-native";

import { ServerLegalLinks } from "@/components/servers/server-legal-links";
import { Field, Fingerprint, PrimaryButton, QrScanModal, SecondaryButton, useServerUi } from "@/components/servers/server-ui";
import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import type { NativeProbeResult } from "gdot-tls-pinning";
import { isDevBuild } from "@/lib/servers/build-defaults";
import type { CheckedDraft, ServerDraft } from "@/lib/servers/profile-service";
import { defaultAnchorIndex, LEAF_MODE_WARNING } from "@/lib/servers/server-ui-text";
import { useAppServices } from "@/lib/services/app-services-context";

const errText = (e: unknown) => (e instanceof Error ? e.message : "Unknown error");

export default function ServerAddScreen() {
  const colors = useColors();
  const ui = useServerUi();
  const router = useRouter();
  const services = useAppServices();
  const [url, setUrl] = useState("");
  const [name, setName] = useState("");
  const [pins, setPins] = useState("");
  const [backupPins, setBackupPins] = useState("");
  const [code, setCode] = useState("");
  const [leaf, setLeaf] = useState(false);
  const [scan, setScan] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [probe, setProbe] = useState<{ draft: ServerDraft; chain: NativeProbeResult["chain"]; pick: number } | null>(null);
  const [checked, setChecked] = useState<CheckedDraft | null>(null);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const check = (draft: ServerDraft) => run(async () => setChecked(await services.profiles.checkDraft(draft)));

  const fromCode = (text: string) => {
    setScan(false);
    void run(async () => {
      const draft = services.profiles.draftFromQr(text);
      setChecked(await services.profiles.checkDraft(draft));
    });
  };

  const fromManual = () =>
    run(async () => {
      const draft = services.profiles.draftFromManual({ url, name, pins, backupPins, leaf });
      if (draft.pins.length > 0 || draft.baseUrl.startsWith("http://")) {
        setChecked(await services.profiles.checkDraft(draft));
        return;
      }
      const r = await services.profiles.probeDraft(draft);
      setProbe({ draft, chain: r.chain, pick: defaultAnchorIndex(r.chain) });
    });

  const save = (switchNow: boolean) =>
    run(async () => {
      if (!checked) return;
      const r = await services.profiles.saveChecked(checked, { switchNow });
      if (switchNow && !r.restarted) Alert.alert("Restart the app", "Close the app completely and open it again to use " + r.profile.displayName + ".");
      if (!switchNow) router.replace("/servers" as Href);
    });

  if (checked) {
    const p = checked.profile;
    return (
      <ScrollView contentContainerStyle={ui.container} testID="server-add-checked">
        <ThemedText type="subtitle">{p.displayName}</ThemedText>
        <ThemedText style={ui.muted}>{p.baseUrl}</ThemedText>
        <View style={ui.card}>
          <ThemedText type="defaultSemiBold">Server ID</ThemedText>
          <ThemedText testID="server-add-id" style={ui.mono} selectable>
            {p.serverId}
          </ThemedText>
          {p.pins.length ? <ThemedText type="defaultSemiBold">Server security code</ThemedText> : null}
          {p.pins.map((x) => (
            <Fingerprint key={x.sha256} pin={x.sha256} />
          ))}
          {p.trustMode !== "pinned" ? <ThemedText style={ui.warn}>Not pinned — development builds only.</ThemedText> : null}
        </View>
        <ServerLegalLinks
          privacyPolicyUrl={p.privacyPolicyUrl}
          termsUrl={p.termsUrl}
          operatorContact={p.operatorContact}
          testIDPrefix="server-add-legal"
        />
        {checked.needsUpdate ? (
          <ThemedText testID="server-add-update" style={ui.warn}>
            This server needs a newer version of the app ({checked.info.minClientVersion}). Update the app before using it.
          </ThemedText>
        ) : null}
        {error ? <ThemedText style={ui.error}>{error}</ThemedText> : null}
        <PrimaryButton label="Add and switch to it" testID="server-add-switch" busy={busy} onPress={() => void save(true)} />
        <SecondaryButton label="Add, keep using this server" testID="server-add-save" disabled={busy} onPress={() => void save(false)} />
        <SecondaryButton label="Cancel" onPress={() => setChecked(null)} />
      </ScrollView>
    );
  }

  if (probe) {
    const cert = probe.chain[probe.pick]!;
    return (
      <ScrollView contentContainerStyle={ui.container} testID="server-add-probe">
        <ThemedText type="subtitle">Check the server’s fingerprint</ThemedText>
        <ThemedText style={ui.muted}>
          Compare this fingerprint with the one the server’s admin gave you (in person, or over a channel you already trust). Continue only if every group matches.
        </ThemedText>
        {probe.chain.map((c, i) => (
          <ScalePressable
            key={c.pin + i}
            testID={"server-probe-cert-" + i}
            accessibilityRole="button"
            style={[ui.card, i === probe.pick ? { borderColor: colors.tint, borderWidth: 2 } : null]}
            contentStyle={{ gap: 6 }}
            onPress={() => setProbe({ ...probe, pick: i })}
          >
            <ThemedText type="defaultSemiBold">{i === 0 ? "Server certificate" : c.isCa ? "Certificate authority" : "Certificate"}</ThemedText>
            <ThemedText style={ui.muted}>{c.subject}</ThemedText>
            <Fingerprint pin={c.pin} testID={"server-probe-fp-" + i} />
          </ScalePressable>
        ))}
        {probe.pick === 0 ? <ThemedText style={ui.warn}>{LEAF_MODE_WARNING}</ThemedText> : null}
        {error ? <ThemedText style={ui.error}>{error}</ThemedText> : null}
        <PrimaryButton
          label="The fingerprint matches — trust it"
          testID="server-probe-trust"
          busy={busy}
          onPress={() => void check(services.profiles.withConfirmedPin(probe.draft, cert.pin, probe.pick === 0 ? "leaf" : "anchor"))}
        />
        <SecondaryButton label="It doesn't match — cancel" testID="server-probe-cancel" onPress={() => setProbe(null)} />
      </ScrollView>
    );
  }

  return (
    <ScrollView contentContainerStyle={ui.container} testID="server-add-screen">
      <ThemedText type="subtitle">Scan the server’s code</ThemedText>
      <ThemedText style={ui.muted}>The server’s admin can show a code with its address and security code.</ThemedText>
      <PrimaryButton label="Scan code" testID="server-add-scan" disabled={busy} onPress={() => setScan(true)} />
      <Field label="Or paste the code" value={code} onChangeText={setCode} placeholder="gdot-server:v1:…" testID="server-add-code" />
      <SecondaryButton label="Use this code" testID="server-add-code-go" disabled={busy || !code.trim()} onPress={() => fromCode(code)} />

      <ThemedText type="subtitle" style={{ marginTop: 12 }}>
        Or enter it yourself
      </ThemedText>
      <Field label="Address" value={url} onChangeText={setUrl} placeholder="https://chat.example.org" keyboardType="url" testID="server-add-url" />
      <Field label="Name (optional)" value={name} onChangeText={setName} placeholder="Work" testID="server-add-name" />
      <Field label="Security code (from the server's admin)" value={pins} onChangeText={setPins} placeholder="Code from the admin" multiline testID="server-add-pins" />
      <Field label="Backup security code (optional)" value={backupPins} onChangeText={setBackupPins} placeholder="Code from the admin" multiline testID="server-add-backup" />
      <View style={ui.row}>
        <Switch testID="server-add-leaf" value={leaf} onValueChange={setLeaf} />
        <ThemedText style={{ flex: 1 }}>This code is for the server’s own certificate</ThemedText>
      </View>
      {leaf ? <ThemedText style={ui.warn}>{LEAF_MODE_WARNING}</ThemedText> : null}
      <ThemedText style={ui.muted}>
        No security code? The app shows the server’s security code next, for you to compare.{isDevBuild() ? " (Development build: http addresses are allowed.)" : ""}
      </ThemedText>
      {error ? (
        <ThemedText testID="server-add-error" style={ui.error}>
          {error}
        </ThemedText>
      ) : null}
      <PrimaryButton label="Check server" testID="server-add-check" busy={busy} disabled={!url.trim()} onPress={() => void fromManual()} />
      <QrScanModal visible={scan} title="Scan the server's code" onCode={fromCode} onClose={() => setScan(false)} />
    </ScrollView>
  );
}
