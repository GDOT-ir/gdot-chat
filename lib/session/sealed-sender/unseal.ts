import { MessagePaddingError, unpadMessagePlaintext } from "@/lib/crypto/message-padding";
import type { MessageEnvelopeDto } from "@/lib/api/api-types";
import { base64ToBytes, bytesToBase64, bytesToText } from "@/lib/crypto/encoding";
import {
  SealedSenderError,
  bytesEqual,
  normalizeIdentityKey32,
  unsealEnvelope,
  verifySenderCertificate,
} from "@/lib/crypto/sealed-sender";
import type { SealedSenderServiceDeps } from "./types";

export async function unsealInboundEnvelopeImpl(
  deps: SealedSenderServiceDeps,
  clock: () => number,
  useLibSignal: boolean,
  env: MessageEnvelopeDto,
): Promise<{ envelope: MessageEnvelopeDto; isOwnGroupEcho: boolean; decryptedPlaintext?: string }> {
  const cfg = deps.getServerConfig();
  const local = await deps.getLocalIdentity();
  if (!local) {
    throw new SealedSenderError("UNSEAL_FAILED", "Local identity unavailable");
  }
  if (useLibSignal) {
    const ls = deps.libSignal!;
    const trustRoot = base64ToBytes(cfg!.libSignalTrustRootPublicKey!);
    const sealedBytes = base64ToBytes(env.ciphertextBase64);
    let dec;
    try {
      dec = await ls.provider.sealedSenderDecryptMessage(
        ls.stores,
        local.deviceId,
        1,
        trustRoot,
        clock(),
        sealedBytes,
      );
    } catch (e) {
      const msg = (e instanceof Error ? e.message : String(e)).toLowerCase();
      if (env.groupId && (msg.includes("self-sent") || msg.includes("selfsend"))) {
        return { envelope: env, isOwnGroupEcho: true };
      }
      if (
        env.groupId &&
        (msg.includes("no sender key") ||
          (msg.includes("sender key") && msg.includes("not found")) ||
          msg.includes("missing sender key") ||
          msg.includes("invalid key") ||
          msg.includes("session not found") ||
          msg.includes("no session"))
      ) {
        throw new SealedSenderError("MISSING_SENDER_KEY", "Missing Sender Key for sealed group message");
      }
      if (msg.includes("certificate") || msg.includes("expired")) {
        throw new SealedSenderError("BAD_CERT_SIGNATURE", e instanceof Error ? e.message : String(e));
      }
      throw new SealedSenderError("UNSEAL_FAILED", e instanceof Error ? e.message : String(e));
    }
    const senderDeviceId = dec.senderUuid;
    const senderUserId = dec.senderE164 ?? "";
    const isOwnGroupEcho = Boolean(env.groupId && senderDeviceId === local.deviceId);
    if (!isOwnGroupEcho) {
      const verified = await deps.lookupVerifiedDevice(senderUserId, senderDeviceId);
      if (!verified || !verified.active) {
        throw new SealedSenderError("UNVERIFIED_SENDER", "Sender device is not active in verified device list");
      }
      if (
        dec.senderIdentityKey &&
        !bytesEqual(normalizeIdentityKey32(verified.identityKey), normalizeIdentityKey32(dec.senderIdentityKey))
      ) {
        throw new SealedSenderError("IDENTITY_MISMATCH", "Sender certificate identity key does not match verified device list");
      }
    }
    let unpaddedPlaintext: Uint8Array;
    try {
      unpaddedPlaintext = unpadMessagePlaintext(dec.plaintext);
    } catch (e) {
      if (e instanceof MessagePaddingError) {
        throw new SealedSenderError("BAD_SEALED_FORMAT", e.message);
      }
      throw e;
    }
    return {
      envelope: {
        ...env,
        senderUserId,
        senderDeviceId,
        messageType: env.groupId ? 4 : dec.ciphertextMessageType,
        ciphertextBase64: "",
        sealed: true,
      },
      isOwnGroupEcho,
      decryptedPlaintext: bytesToText(unpaddedPlaintext),
    };
  }
  if (!cfg || !cfg.serverId || !cfg.senderCertPublicKey) {
    throw new SealedSenderError("BAD_CERT_SIGNATURE", "No pinned senderCertPublicKey for active server");
  }
  const opened = unsealEnvelope({
    sealedBytes: base64ToBytes(env.ciphertextBase64),
    serverId: cfg.serverId,
    recipientDeviceId: local.deviceId,
    recipientIdentityPrivateKey: local.identityPrivateKey,
    recipientIdentityPublicKey: local.identityPublicKey,
  });
  const cert = verifySenderCertificate({
    certBytes: opened.senderCertBytes,
    pinnedCertPublicKey: base64ToBytes(cfg.senderCertPublicKey),
    expectedServerId: cfg.serverId,
    nowMs: clock(),
  });
  const isOwnGroupEcho = Boolean(env.groupId && cert.deviceId === local.deviceId);
  if (!isOwnGroupEcho) {
    const verified = await deps.lookupVerifiedDevice(cert.userId, cert.deviceId);
    if (!verified || !verified.active) {
      throw new SealedSenderError("UNVERIFIED_SENDER", "Sender device is not active in verified device list");
    }
    if (!bytesEqual(normalizeIdentityKey32(verified.identityKey), cert.identityKey32)) {
      throw new SealedSenderError("IDENTITY_MISMATCH", "Sender certificate identity key does not match verified device list");
    }
  }
  return {
    envelope: {
      ...env,
      senderUserId: cert.userId,
      senderDeviceId: cert.deviceId,
      messageType: opened.innerMessageType,
      ciphertextBase64: bytesToBase64(opened.signalCiphertext),
      sealed: true,
    },
    isOwnGroupEcho,
  };
}
