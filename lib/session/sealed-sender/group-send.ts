import { ApiError } from "@/lib/api/api-client";
import type { SealedGroupRecipientItem } from "@/lib/api/sealed-sender-api";
import { base64ToBytes } from "@/lib/crypto/encoding";
import {
  GroupDeliveryKeyRejectedError,
  GroupSealedSendPendingError,
  type SealedSenderServiceDeps,
} from "./types";

export type GroupSendHost = {
  deps: SealedSenderServiceDeps;
  clock: () => number;
  isConfigured: () => boolean;
  getGroupDeliveryKeyClearedAt: (groupId: string) => Promise<number | null>;
  clearGroupDeliveryKey: (groupId: string, clearedAt?: number) => Promise<void>;
  trySealForDevice: (
    targetUserId: string,
    targetDeviceId: string,
    innerMessageType: number,
    signalCiphertext: Uint8Array,
    skipDeviceAccessKeyCheck?: boolean,
    groupId?: string | null,
  ) => Promise<{ sealedBase64: string; accessKeyBase64: string | null } | null>;
};

/**
 * SEC-89 + SEC-94: strict anonymous sealed group send.
 * Returns null ONLY when sealed sender is explicitly unconfigured/disabled.
 * When configured, empty targets, unsealed targets, 401 rejected keys, and non-401 errors
 * all throw so callers queue durably instead of downgrading to identified groupsApi.send.
 */
export async function sendSealedGroupMessageStrict(
  host: GroupSendHost,
  params: {
    groupId: string;
    targets: { userId: string; deviceId: string }[];
    messageType: number;
    ciphertextBase64: string;
  },
): Promise<{ deliveredCount: number } | null> {
  if (!host.isConfigured()) return null;
  if (params.targets.length === 0) {
    throw new GroupSealedSendPendingError(
      params.groupId,
      "empty_targets",
      await host.getGroupDeliveryKeyClearedAt(params.groupId),
      "No sealed group target devices resolved; queued for retry instead of sending identified.",
    );
  }
  try {
    const ctBytes = base64ToBytes(params.ciphertextBase64);
    const groupKey = await host.deps.store.getGroupDeliveryKey(params.groupId);
    const items: SealedGroupRecipientItem[] = [];
    for (const t of params.targets) {
      const sealed = await host.trySealForDevice(
        t.userId,
        t.deviceId,
        params.messageType,
        ctBytes,
        Boolean(groupKey),
        params.groupId,
      );
      if (!sealed) {
        throw new GroupSealedSendPendingError(
          params.groupId,
          "unsealed_target",
          await host.getGroupDeliveryKeyClearedAt(params.groupId),
          "At least one group target device cannot be sealed yet; queued instead of downgrading.",
        );
      }
      items.push({
        recipientDeviceId: t.deviceId,
        sealedBase64: sealed.sealedBase64,
        accessKeyBase64: groupKey ? null : sealed.accessKeyBase64,
      });
    }
    return await host.deps.api.sendSealedGroupMessage(params.groupId, {
      sealed: items,
      accessKeyBase64: groupKey,
    });
  } catch (e) {
    if (e instanceof GroupSealedSendPendingError || e instanceof GroupDeliveryKeyRejectedError) {
      throw e;
    }
    const hadKey = (await host.deps.store.getGroupDeliveryKey(params.groupId)) !== null;
    const clearedAt = await host.getGroupDeliveryKeyClearedAt(params.groupId);
    if (e instanceof ApiError && e.status === 401 && (hadKey || clearedAt !== null)) {
      const at = clearedAt ?? host.clock();
      await host.clearGroupDeliveryKey(params.groupId, at);
      throw new GroupDeliveryKeyRejectedError(params.groupId, at);
    }
    throw new GroupSealedSendPendingError(
      params.groupId,
      "network_error",
      clearedAt,
      e instanceof Error ? e.message : "Sealed group send failed; queued for retry.",
    );
  }
}
