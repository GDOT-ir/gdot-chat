import { ensureConversation } from "@/lib/auth/start-conversation";
import type { SignalService } from "@/lib/crypto/signal-service";
import type { IConversationStore } from "@/lib/db/conversation-store";
import type { IIdentityStore } from "@/lib/db/identity-store";
import type { Conversation } from "@/lib/db/types";
import type { PeerDirectory } from "@/lib/identity/peer-directory";

export class StartChatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StartChatError";
  }
}

export async function startChatWithUser(params: {
  peerUserId: string;
  peerUsername: string;
  /** Step 9: the contact's devices come from their verified, MIK-pinned device list. */
  peerDirectory: Pick<PeerDirectory, "verifiedDevices">;
  conversationStore: IConversationStore;
  identityStore: IIdentityStore;
  signalService: SignalService;
}): Promise<Conversation> {
  const local = await params.identityStore.getLocalIdentity();
  if (local && local.userId === params.peerUserId) {
    throw new StartChatError("You cannot start a chat with yourself.");
  }

  const verified = await params.peerDirectory.verifiedDevices(params.peerUserId);
  if (verified.blocked === "mik_changed" || verified.blocked === "identity_changed") {
    throw new StartChatError(
      verified.blocked === "mik_changed"
        ? "This user's identity changed. Check their safety number before chatting."
        : "This user rotated a device key. Check their safety number and accept it before chatting.",
    );
  }
  const peerDeviceId = verified.devices[0]?.deviceId;
  if (!peerDeviceId) {
    throw new StartChatError(
      verified.blocked === "no_verified_list"
        ? "This user's devices could not be verified."
        : "This user has no active devices yet.",
    );
  }

  const conversation = await ensureConversation({
    conversationStore: params.conversationStore,
    peerUserId: params.peerUserId,
    peerUsername: params.peerUsername,
    peerDeviceId,
  });

  await params.signalService.ensureSession(
    params.peerUserId,
    conversation.peerDeviceId,
  );

  return conversation;
}
