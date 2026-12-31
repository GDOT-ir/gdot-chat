import type { ProfilePhotoApi } from "@/lib/api/profile-photo-api";
import type { IBlockedSenderStore } from "@/lib/db/blocked-sender-store";
import type { IProfilePhotoStore, PeerProfilePhotoRecord } from "@/lib/db/profile-photo-store";
import type { IProfileStore } from "@/lib/db/profile-store";
import type { PrepareProfilePhotoDeps } from "@/lib/media/profile-photo-pipeline";

export interface ProfilePhotoFileStore {
  writeCiphertext(blobId: string, bytes: Uint8Array): Promise<string>;
  readCiphertext(path: string): Promise<Uint8Array | null>;
  deleteCiphertext(path: string): Promise<void>;
  wipeAll(): Promise<void>;
}

export interface ProfilePhotoAudienceSources {
  listAcceptedPeerUserIds(): Promise<string[]>;
  listActiveGroups(): Promise<{ groupId: string; memberUserIds: string[] }[]>;
  listPendingMessageRequestUserIds(): Promise<string[]>;
  listActiveOwnDeviceIds(): Promise<string[]>;
  getLocalIdentity(): Promise<{ userId: string; deviceId: string } | null>;
}

export interface ProfilePhotoTransport {
  sendDirectControl(peerUserId: string, plaintext: string): Promise<void>;
  sendGroupControl(groupId: string, plaintext: string): Promise<void>;
  sendOwnDeviceControl(deviceId: string, plaintext: string): Promise<void>;
}

export interface ProfilePhotoServiceDeps {
  store: IProfilePhotoStore;
  profileStore: Pick<IProfileStore, "get" | "save">;
  api: Pick<ProfilePhotoApi, "upload" | "deleteOwn" | "downloadAnonymous" | "downloadFederated">;
  files: ProfilePhotoFileStore;
  blockedSenderStore: Pick<IBlockedSenderStore, "isBlocked" | "list" | "block" | "unblock">;
  audience: ProfilePhotoAudienceSources;
  transport: ProfilePhotoTransport;
  prepareDeps?: PrepareProfilePhotoDeps;
  clock?: () => number;
  onChanged?: () => void;
}

export interface ResolvedPeerProfile {
  userId: string;
  displayName: string | null;
  fullPhotoBytes: Uint8Array | null;
  previewBytes: Uint8Array | null;
  state: PeerProfilePhotoRecord["state"];
}

export interface ProfilePhotoInboundContext {
  deps: ProfilePhotoServiceDeps;
  clock: () => number;
  decryptedMemoryCache: Map<string, Uint8Array>;
  inFlightDownloads: Map<string, Promise<Uint8Array | null>>;
}
