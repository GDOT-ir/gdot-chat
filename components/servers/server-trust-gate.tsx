/**
 * Phase 3 round 4 — blocks the app while the active server cannot be trusted:
 *  - PIN_MISMATCH: the server's certificate does not match its pin (possible interception). The
 *    new pin is never accepted with one tap (decision 8): the user types or scans it on the
 *    server's page.
 *  - SERVER_CHANGED: the address answers as another server; this profile's data stays unused.
 *  - unconfirmed: an existing install without a pin confirms the server's fingerprint once
 *    (decision 6).
 * Server screens stay usable under the gate (switch, replace a pin, add a server).
 */
import { type Href, usePathname, useRouter } from "expo-router";
import React, { useState } from "react";
import { ScrollView, StyleSheet, View } from "react-native";
import { useStore } from "zustand";

import { Field, Fingerprint, PrimaryButton, SecondaryButton, useServerUi } from "@/components/servers/server-ui";
import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import type { NativeProbeResult } from "gdot-tls-pinning";
import { activeProfile } from "@/lib/servers/active-profile";
import { clearTrustBlock, pinStatus, type TrustBlock } from "@/lib/servers/pin-status";
import { defaultAnchorIndex, PIN_MISMATCH_TEXT, SERVER_CHANGED_TEXT } from "@/lib/servers/server-ui-text";
import { probeServer } from "@/lib/servers/tls-pinning";
import { useAppServices } from "@/lib/services/app-services-context";
import { useColors } from "@/stores/theme-store";

const errText = (e: unknown) => (e instanceof Error ? e.message : "Unknown error");

export function isServerRoute(path: string): boolean {
  return path === "/servers" || path.startsWith("/server-add") || path.startsWith("/server-detail");
}

function ConfirmServer({ onDone }: { onDone: () => void }) {
  const services = useAppServices();
  const colors = useColors();
  const ui = useServerUi();
  const p = activeProfile();
  const [chain, setChain] = useState<NativeProbeResult["chain"] | null>(null);
  const [pick, setPick] = useState(0);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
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
  return (
    <>
      <ThemedText type="title">Confirm your server</ThemedText>
      <ThemedText style={ui.muted}>
        This app now checks your server’s security certificate itself. Confirm once that {p.displayName} ({p.baseUrl}) is really your server: compare
        its fingerprint with the one the server’s admin published.
      </ThemedText>
      {!chain ? (
        <PrimaryButton
          label="Show the server's fingerprint"
          testID="trust-gate-probe"
          busy={busy}
          onPress={() =>
            void run(async () => {
              const r = await probeServer(p.baseUrl);
              setChain(r.chain);
              setPick(defaultAnchorIndex(r.chain));
            })
          }
        />
      ) : (
        <>
          {chain.map((c, i) => (
            <ScalePressable key={c.pin + i} testID={"trust-gate-cert-" + i} accessibilityRole="button" onPress={() => setPick(i)} style={[ui.card, i === pick ? { borderColor: colors.tint, borderWidth: 2 } : null]} contentStyle={{ gap: 6 }}>
              <ThemedText type="defaultSemiBold">{i === 0 ? "Server certificate" : "Certificate authority"}</ThemedText>
              <ThemedText style={ui.muted}>{c.subject}</ThemedText>
              <Fingerprint pin={c.pin} />
            </ScalePressable>
          ))}
          <PrimaryButton
            label="It matches — trust this server"
            testID="trust-gate-confirm"
            busy={busy}
            onPress={() =>
              void run(async () => {
                await services.profiles.confirmActivePin(chain[pick]!.pin, pick === 0 ? "leaf" : "anchor");
                onDone();
              })
            }
          />
        </>
      )}
      <Field label="Or type the pin the admin gave you" value={typed} onChangeText={setTyped} placeholder="sha256/…" testID="trust-gate-typed" multiline />
      <SecondaryButton
        label="Use this pin"
        testID="trust-gate-typed-go"
        disabled={!typed.trim() || busy}
        onPress={() =>
          void run(async () => {
            await services.profiles.confirmActivePin(typed, "anchor");
            onDone();
          })
        }
      />
      {error ? (
        <ThemedText testID="trust-gate-error" style={ui.error}>
          {error}
        </ThemedText>
      ) : null}
    </>
  );
}

function BlockBody({ block }: { block: TrustBlock }) {
  const ui = useServerUi();
  switch (block.code) {
    case "PIN_MISMATCH":
      return (
        <>
          <ThemedText type="title">Connection refused</ThemedText>
          <ThemedText testID="trust-gate-text">{PIN_MISMATCH_TEXT}</ThemedText>
          {block.mismatch.seenPins.length ? (
            <View style={ui.card}>
              <ThemedText type="defaultSemiBold">What the server presented (for the admin)</ThemedText>
              {block.mismatch.seenPins.map((p, i) => (
                <Fingerprint key={p + i} pin={p} />
              ))}
            </View>
          ) : null}
        </>
      );
    case "SERVER_CHANGED":
      return (
        <>
          <ThemedText type="title">This is a different server</ThemedText>
          <ThemedText testID="trust-gate-text">{SERVER_CHANGED_TEXT}</ThemedText>
        </>
      );
    case "PINNING_UNAVAILABLE":
      return (
        <>
          <ThemedText type="title">Update the app</ThemedText>
          <ThemedText testID="trust-gate-text">This build of the app cannot check your server’s certificate, so it does not connect. Install the latest version.</ThemedText>
        </>
      );
    default:
      return (
        <>
          <ThemedText type="title">Can’t connect safely</ThemedText>
          <ThemedText testID="trust-gate-text">This server is not set up for a secure connection in this build of the app. Use another server or ask its admin for a pinned https address.</ThemedText>
        </>
      );
  }
}

export function ServerTrustGate() {
  const router = useRouter();
  const path = usePathname();
  const colors = useColors();
  const ui = useServerUi();
  const block = useStore(pinStatus, (s) => s.block);
  const [confirmed, setConfirmed] = useState(false);
  const unconfirmed = !confirmed && activeProfile().trustMode === "unconfirmed";
  if (isServerRoute(path) || (!block && !unconfirmed)) return null;
  const blockKind = block?.code ?? "PIN_UNCONFIRMED";
  return (
    <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.background }]} testID={"trust-gate-" + blockKind}>
      <ScrollView contentContainerStyle={[ui.container, { paddingTop: 64 }]}>
        {block && block.code !== "PIN_UNCONFIRMED" ? (
          <BlockBody block={block} />
        ) : (
          <ConfirmServer
            onDone={() => {
              setConfirmed(true);
              clearTrustBlock();
            }}
          />
        )}
        {block?.code === "PIN_MISMATCH" ? (
          <PrimaryButton label="Enter the new pin" testID="trust-gate-newpin" onPress={() => router.push(("/server-detail?id=" + encodeURIComponent(activeProfile().id)) as Href)} />
        ) : null}
        {block && block.code !== "PIN_UNCONFIRMED" && block.code !== "SERVER_CHANGED" ? <SecondaryButton label="Try again" testID="trust-gate-retry" onPress={clearTrustBlock} /> : null}
        <SecondaryButton label="Use another server" testID="trust-gate-servers" onPress={() => router.push("/servers" as Href)} />
      </ScrollView>
    </View>
  );
}
