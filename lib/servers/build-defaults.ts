/**
 * Round 4: the server this build was made for (EXPO_PUBLIC_* at build time) becomes the "default"
 * profile. Its address, key-transparency key and login origin always come from the build; what
 * the phone learned later (confirmed pins, rotations, server id) is kept in the registry.
 *
 * EXPO_PUBLIC_SERVER_PINS / EXPO_PUBLIC_SERVER_BACKUP_PINS: comma-separated SPKI pins of the
 * project intermediate and its backup. EXPO_PUBLIC_SERVER_PIN_MODE=leaf opts into leaf pinning.
 */
import { resolveApiBaseUrl } from "@/lib/config/api-base-url";

import {
  DEFAULT_PROFILE_ID,
  normalizeBaseUrl,
  parsePinList,
  type PinMode,
  type ServerProfile,
  type SpkiPin,
  type TrustMode,
} from "./profile-types";

export type BuildServerDefaults = {
  baseUrl: string | null;
  /** Why baseUrl is missing (re-thrown when the app needs the address). */
  urlError: Error | null;
  pins: string[];
  backupPins: string[];
  pinMode: PinMode;
  name: string | null;
  ktPublicKey: string | null;
  senderCertPublicKey?: string | null;
  libSignalTrustRootPublicKey?: string | null;
  loginOrigin: string;
  dev: boolean;
};

function envPins(raw: string | undefined): string[] {
  if (!raw || !raw.trim()) return [];
  try {
    return parsePinList(raw);
  } catch {
    return [];
  }
}

export function isDevBuild(): boolean {
  return typeof __DEV__ !== "undefined" && !!__DEV__;
}

export function readBuildDefaults(): BuildServerDefaults {
  let baseUrl: string | null = null;
  let urlError: Error | null = null;
  try {
    baseUrl = normalizeBaseUrl(resolveApiBaseUrl());
  } catch (e) {
    urlError = e instanceof Error ? e : new Error(String(e));
  }
  const hasProcess = typeof process !== "undefined";
  return {
    baseUrl,
    urlError,
    pins: envPins(hasProcess ? process.env.EXPO_PUBLIC_SERVER_PINS : undefined),
    backupPins: envPins(hasProcess ? process.env.EXPO_PUBLIC_SERVER_BACKUP_PINS : undefined),
    pinMode: hasProcess && process.env.EXPO_PUBLIC_SERVER_PIN_MODE === "leaf" ? "leaf" : "anchor",
    name: (hasProcess ? process.env.EXPO_PUBLIC_SERVER_NAME?.trim() : undefined) || null,
    ktPublicKey: (hasProcess ? process.env.EXPO_PUBLIC_KT_PUBLIC_KEY : undefined) ?? null,
    senderCertPublicKey: (hasProcess ? process.env.EXPO_PUBLIC_SENDER_CERT_PUBLIC_KEY : undefined) ?? null,
    libSignalTrustRootPublicKey: (hasProcess ? process.env.EXPO_PUBLIC_LIBSIGNAL_TRUST_ROOT_PUBLIC_KEY : undefined) ?? null,
    loginOrigin: (hasProcess ? process.env.EXPO_PUBLIC_LOGIN_ORIGIN : undefined) ?? "gdot-chat",
    dev: isDevBuild(),
  };
}

const buildPin = (sha256: string, label: string, now: number): SpkiPin => ({ sha256, label, source: "build", addedAt: now });

function hostLabel(baseUrl: string | null): string {
  if (!baseUrl) return "Server";
  return baseUrl.replace(/^https?:\/\//, "").replace(/[:/].*$/, "");
}

/**
 * The default profile: build values merged with what the registry remembers. Pins the user
 * confirmed or a rotation added stay; build pins are always present.
 */
export function buildDefaultProfile(b: BuildServerDefaults, now: number, stored?: ServerProfile | null): ServerProfile {
  const keep = (list: SpkiPin[] | undefined) => (list ?? []).filter((p) => p.source !== "build");
  const pins = [...b.pins.map((p, i) => buildPin(p, "Build pin " + (i + 1), now)), ...keep(stored?.pins)].filter(
    (p, i, all) => all.findIndex((q) => q.sha256 === p.sha256) === i,
  );
  const backupPins = [...b.backupPins.map((p, i) => buildPin(p, "Build backup pin " + (i + 1), now)), ...keep(stored?.backupPins)].filter(
    (p, i, all) => all.findIndex((q) => q.sha256 === p.sha256) === i && !pins.some((q) => q.sha256 === p.sha256),
  );
  const baseUrl = b.baseUrl ?? "";
  let trustMode: TrustMode;
  if (baseUrl.startsWith("http://")) trustMode = "dev-http";
  else if (pins.length + backupPins.length > 0) trustMode = "pinned";
  else trustMode = b.dev ? "system" : "unconfirmed";
  return {
    id: DEFAULT_PROFILE_ID,
    displayName: stored?.displayName || b.name || hostLabel(b.baseUrl),
    baseUrl,
    serverId: stored?.serverId ?? null,
    pins,
    backupPins,
    pinMode: stored?.pinMode === "leaf" || b.pinMode === "leaf" ? "leaf" : "anchor",
    trustMode,
    rotationSeq: stored?.rotationSeq ?? 0,
    ktPublicKey: b.ktPublicKey,
    senderCertPublicKey: b.senderCertPublicKey ?? null,
    libSignalTrustRootPublicKey: b.libSignalTrustRootPublicKey ?? stored?.libSignalTrustRootPublicKey ?? null,
    loginOrigin: b.loginOrigin,
    minClientVersion: stored?.minClientVersion ?? null,
    createdAt: stored?.createdAt ?? now,
    lastUsedAt: stored?.lastUsedAt ?? now,
    accountCreated: stored?.accountCreated ?? true,
  };
}
