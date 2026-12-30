/**
 * Auto-download rules for incoming media.
 * Manual tap-to-download does not use this check.
 * Message requests and pending group invites never auto-download.
 */
import type { AutoDownloadPolicy } from "@/stores/media-store";

import { t } from "@/lib/i18n";
export type NetworkKind = string | null;

export function autoDownloadAllowed(input: {
  policy: AutoDownloadPolicy;
  networkType: NetworkKind;
  fromOwnDevice: boolean;
  accepted: boolean;
}): boolean {
  if (input.fromOwnDevice) return true;
  if (!input.accepted) return false;
  if (input.policy === "never") return false;
  if (input.policy === "always") return true;
  return input.networkType === "WIFI" || input.networkType === "ETHERNET";
}

export async function readNetworkType(): Promise<NetworkKind> {
  try {
    const Network = await import("expo-network");
    const state = await Network.getNetworkStateAsync();
    return state.type ?? null;
  } catch {
    return null;
  }
}

export async function shouldAutoDownloadIncoming(input: {
  policy: AutoDownloadPolicy;
  fromOwnDevice: boolean;
  accepted: boolean;
  networkType?: NetworkKind;
}): Promise<boolean> {
  const networkType =
    input.networkType !== undefined
      ? input.networkType
      : input.policy === "wifi" && !input.fromOwnDevice && input.accepted
        ? await readNetworkType()
        : null;
  return autoDownloadAllowed({
    policy: input.policy,
    networkType,
    fromOwnDevice: input.fromOwnDevice,
    accepted: input.accepted,
  });
}

export const AUTO_DOWNLOAD_LABELS: Record<AutoDownloadPolicy, string> = {
  wifi: t("autoDownload.wifi"),
  always: t("autoDownload.always"),
  never: t("autoDownload.never"),
};
