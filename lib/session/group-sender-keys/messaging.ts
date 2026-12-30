import { padMessagePlaintext, unpadMessagePlaintext } from "@/lib/crypto/message-padding";
import {
  base64ToBytes,
  bytesToBase64,
  bytesToText,
  textToBytes,
} from "@/lib/crypto/encoding";
import {
  decryptSenderKey,
  encryptSenderKey,
  parseSenderKeyCiphertextMessage,
  SENDER_KEY_MESSAGE_TYPE,
  SenderKeyError,
  serializeSenderKeyCiphertext,
  type SenderKeyState,
} from "@/lib/crypto/sender-keys";
import { SignalCiphertextType } from "@/lib/crypto/signal-crypto-provider";
import {
  serializeGroupControlPayload,
  type GroupControlEvent,
} from "@/lib/protocol/payload";
import { GroupDeliveryKeyRejectedError, GroupSealedSendPendingError } from "@/lib/session/sealed-sender-service";
import { GroupDeliveryKeyPendingError } from "./delivery-key-rotation";
import {
  ensureOwnLibSignalDistributionId,
  ensureOwnSendingKey,
  membershipHead,
  persistOwn,
} from "./own-keys";
import { autoRequestSenderKey, distributeOwnKey } from "./sharing";
import {
  isMissingLibSignalSenderKeyError,
  readMembershipHead,
  withMembershipHead,
  type GroupSenderKeyHost,
} from "./types";

/**
 * Encrypt arbitrary plaintext + fan-out via Groups API (Sender Keys).
 */
export async function encryptAndSendGroupPlaintext(
  host: GroupSenderKeyHost,
  groupId: string,
  plaintext: string,
): Promise<{ envelopeIds: string[] }> {
  const boundDistribute = (g: string, s?: SenderKeyState) => distributeOwnKey(host, g, s);
  const blocked = await host.getDeps().assertCanSend?.(groupId);
  if (blocked) throw new Error(blocked);
  await ensureOwnSendingKey(host, groupId, boundDistribute);
  const head = await membershipHead(host, groupId).catch(() => null);
  const payloadBytes = padMessagePlaintext(textToBytes(withMembershipHead(plaintext, head)));

  let ctBase64: string;
  let sealedInnerType: number = SENDER_KEY_MESSAGE_TYPE;
  const deps = host.getDeps();
  if (deps.libSignal) {
    const distributionId = await ensureOwnLibSignalDistributionId(host, groupId, false);
    const ct = await deps.libSignal.provider.groupEncrypt(
      deps.libSignal.stores,
      { name: deps.localDeviceId, deviceId: 1 },
      distributionId,
      payloadBytes,
    );
    ctBase64 = bytesToBase64(ct.body);
    sealedInnerType = SignalCiphertextType.SENDERKEY;
  } else {
    const state = await ensureOwnSendingKey(host, groupId, boundDistribute);
    const { wire, nextState } = await encryptSenderKey(state, payloadBytes);
    await persistOwn(host, groupId, nextState);
    const wireJson = serializeSenderKeyCiphertext(wire);
    ctBase64 = bytesToBase64(textToBytes(wireJson));
  }

  const sealedSender = host.getSealedSender();
  const resolveSealedTargets = host.getResolveSealedTargets();
  if (sealedSender?.isConfigured()) {
    // SEC-89 + SEC-94: while sealed sender is configured, NEVER downgrade to identified groupsApi.send.
    // Hold durably in waiting_for_group_key for cleared keys, empty targets, unsealed targets, or transient errors.
    const clearedAt = await sealedSender.getGroupDeliveryKeyClearedAt(groupId);
    if (clearedAt !== null) {
      throw new GroupDeliveryKeyPendingError(groupId, clearedAt);
    }
    if (!resolveSealedTargets) {
      throw new GroupDeliveryKeyPendingError(groupId, host.getDeps().clock ? host.getDeps().clock!() : Date.now());
    }
    const targets = await resolveSealedTargets(groupId).catch(() => []);
    if (targets.length === 0) {
      throw new GroupDeliveryKeyPendingError(groupId, host.getDeps().clock ? host.getDeps().clock!() : Date.now());
    }
    try {
      const sealedRes = await sealedSender.trySendSealedGroupMessage({
        groupId,
        targets,
        messageType: sealedInnerType,
        ciphertextBase64: ctBase64,
      });
      if (sealedRes) return { envelopeIds: [] };
      throw new GroupDeliveryKeyPendingError(groupId, host.getDeps().clock ? host.getDeps().clock!() : Date.now());
    } catch (e) {
      if (e instanceof GroupDeliveryKeyRejectedError) {
        throw new GroupDeliveryKeyPendingError(groupId, e.clearedAt);
      }
      if (e instanceof GroupSealedSendPendingError) {
        throw new GroupDeliveryKeyPendingError(groupId, e.clearedAt ?? (host.getDeps().clock ? host.getDeps().clock!() : Date.now()));
      }
      throw new GroupDeliveryKeyPendingError(groupId, host.getDeps().clock ? host.getDeps().clock!() : Date.now());
    }
  }
  // sealed-fallback-allow: user-chosen-identified
  const result = await host.getDeps().groupsApi.send(groupId, {
    messageType: SENDER_KEY_MESSAGE_TYPE,
    ciphertextBase64: ctBase64,
  });
  return { envelopeIds: result.envelopeIds };
}

/** Run membership-head and MIK hooks for a group plaintext already decrypted via libsignal Sealed Sender. */
export function notifyDecryptedGroupPlaintext(
  host: GroupSenderKeyHost,
  groupId: string,
  senderUserId: string,
  text: string,
): void {
  const deps = host.getDeps();
  const head = deps.onPeerMembershipHead ? readMembershipHead(text) : null;
  if (head) {
    // Off the decrypt path: a refetch may take a while and must not block this envelope.
    void Promise.resolve()
      .then(() => host.getDeps().onPeerMembershipHead!(groupId, senderUserId, head))
      .catch(() => undefined);
  }
  if (deps.checkMemberIdentity && senderUserId !== deps.localUserId) {
    void Promise.resolve()
      .then(() => host.getDeps().checkMemberIdentity!(groupId, senderUserId))
      .catch(() => undefined);
  }
}

export async function encryptAndSendGroupText(
  host: GroupSenderKeyHost,
  groupId: string,
  text: string,
): Promise<{ envelopeIds: string[] }> {
  // Raw text for backwards-compatible decrypt helpers; structured
  // payloads (media/reaction/control) use encryptAndSendGroupPlaintext.
  return encryptAndSendGroupPlaintext(host, groupId, text);
}

/** Actor-authenticated membership/control event (E2EE via Sender Keys). */
export async function sendGroupControl(
  host: GroupSenderKeyHost,
  groupId: string,
  event: GroupControlEvent,
  opts?: { subjectUserId?: string; name?: string },
): Promise<{ envelopeIds: string[] }> {
  return encryptAndSendGroupPlaintext(
    host,
    groupId,
    serializeGroupControlPayload({
      event,
      actorUserId: host.getDeps().localUserId,
      subjectUserId: opts?.subjectUserId,
      name: opts?.name,
    }),
  );
}

/**
 * Decrypt group envelope ciphertext (base64 of UTF-8 JSON wire).
 * `missing_key` → leave on server and request distribution.
 * `failed` → permanent (legacy v1, unsigned, bad signature, corrupt).
 */
export async function tryDecryptGroupCiphertext(
  host: GroupSenderKeyHost,
  args: {
    groupId: string;
    senderUserId: string;
    senderDeviceId: string;
    ciphertextBase64: string;
  },
): Promise<{ text: string } | "missing_key" | "failed"> {
  const deps = host.getDeps();
  if (deps.libSignal) {
    let ctBytes: Uint8Array;
    try {
      ctBytes = base64ToBytes(args.ciphertextBase64);
    } catch {
      return "failed";
    }
    if (ctBytes.length > 0 && ctBytes[0] === 0x7b) {
      return "failed";
    }
    try {
      const pt = await deps.libSignal.provider.groupDecrypt(
        deps.libSignal.stores,
        { name: args.senderDeviceId, deviceId: 1 },
        ctBytes,
      );
      const text = bytesToText(unpadMessagePlaintext(pt));
      notifyDecryptedGroupPlaintext(host, args.groupId, args.senderUserId, text);
      return { text };
    } catch (e) {
      if (isMissingLibSignalSenderKeyError(e)) {
        autoRequestSenderKey(host, args.groupId, args.senderUserId, args.senderDeviceId);
        return "missing_key";
      }
      return "failed";
    }
  }
  let wireJson: string;
  try {
    wireJson = bytesToText(base64ToBytes(args.ciphertextBase64));
  } catch {
    return "failed";
  }
  const parsed = parseSenderKeyCiphertextMessage(wireJson);
  if (!parsed) return "failed";
  if (parsed.kind !== "v2") {
    deps.logSecurityEvent?.({
      kind: "group_ciphertext",
      groupId: args.groupId,
      reason: "unsupported_version",
    });
    return "failed";
  }
  const wire = parsed.wire;

  const stored = await deps.store.get(
    args.groupId,
    args.senderUserId,
    args.senderDeviceId,
    wire.keyId,
  );
  if (!stored) {
    // Best-effort request (throttled); caller leaves envelope on server for retry.
    autoRequestSenderKey(host, args.groupId, args.senderUserId, args.senderDeviceId);
    return "missing_key";
  }

  try {
    const { plaintext, nextState } = await decryptSenderKey(
      {
        keyId: stored.keyId,
        iteration: stored.iteration,
        chainKey: stored.chainKey,
        signingPublicKey: stored.signingPublicKey,
        signingPrivateKey: null,
      },
      wire,
    );
    await host.getDeps().store.upsert({
      ...stored,
      iteration: nextState.iteration,
      chainKey: nextState.chainKey,
      updatedAt: host.clock(),
    });
    const text = bytesToText(unpadMessagePlaintext(plaintext));
    notifyDecryptedGroupPlaintext(host, args.groupId, args.senderUserId, text);
    return { text };
  } catch (e) {
    if (e instanceof SenderKeyError && e.code === "UNKNOWN_KEY_ID") {
      autoRequestSenderKey(host, args.groupId, args.senderUserId, args.senderDeviceId);
      return "missing_key";
    }
    if (e instanceof SenderKeyError && e.code === "TOO_OLD") {
      // SEC-19: we are > DEFAULT_MAX_SKIP messages behind this sender key.
      // The signature was already verified, so this is the real sender. Ask
      // (throttled) for its fresh distribution, which moves our state forward
      // (see adoptForwardDistributionIfTooFarBehind), and hold the envelope on
      // the server instead of dropping it as a permanent failure.
      autoRequestSenderKey(host, args.groupId, args.senderUserId, args.senderDeviceId);
      return "missing_key";
    }
    if (e instanceof SenderKeyError && e.code === "BAD_SIGNATURE") {
      host.getDeps().logSecurityEvent?.({
        kind: "group_ciphertext",
        groupId: args.groupId,
        reason: "bad_signature",
      });
    }
    return "failed";
  }
}
