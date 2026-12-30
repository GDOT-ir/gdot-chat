import type { IBlockedSenderStore } from "@/lib/db/blocked-sender-store";
import type { IPirStatusStore } from "@/lib/db/pir-status-store";

export interface PirStatusAudienceDeps {
  listAcceptedConversationPeerIds: () => Promise<string[]>;
  listActiveGroupMemberIds: () => Promise<{ groupId: string; userIds: string[] }[]>;
  listBlockedUserIds: () => Promise<string[]>;
  listActiveOwnDeviceIds: () => Promise<string[]>;
  getLocalIdentity: () => Promise<{ userId: string; deviceId: string } | null>;
  getLocalServerDomain?: () => Promise<string | null> | string | null;
}

export interface PirStatusTransportDeps {
  sendDirectControl: (peerUserId: string, plaintext: string) => Promise<void>;
  sendGroupControl: (groupId: string, plaintext: string) => Promise<void>;
  sendOwnDeviceControl: (deviceId: string, plaintext: string) => Promise<void>;
}

export interface PirStatusSlotApi {
  getMySlotIndex: () => Promise<number>;
  rotateSlot: () => Promise<number | null>;
}

export interface PirStatusDistributionDeps {
  store: IPirStatusStore;
  blockedSenderStore: Pick<IBlockedSenderStore, "isBlocked">;
  audience: PirStatusAudienceDeps;
  transport: PirStatusTransportDeps;
  slotApi: PirStatusSlotApi;
  onPeerRemoved?: (userId: string) => void;
  clock?: () => number;
}
