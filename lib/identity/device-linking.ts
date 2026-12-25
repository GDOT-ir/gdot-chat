/**
 * QR device linking (Phase 1 plan step 8; SEC-03, SEC-10, ARC-04).
 *
 * Direction (plan): the NEW device shows a QR, an EXISTING (active) device scans it.
 *
 *   QR = gdot-link:v1:{linkId}:{secret}:{ephPub}:{fingerprint}[:{name}]
 *
 *   - secret (32 B) authenticates both sides to the link session; the server only stores its hash.
 *   - ephPub is the new device's ephemeral X25519 key: the approval payload is sealed to it
 *     (X25519 → HKDF(salt = secret) → AES-256-GCM), so the server never sees it.
 *   - fingerprint = H(deviceId, identityKey, dskPublic, hwLevel, ephPub): the scanning device
 *     checks the keys the server hands it against the QR, so a server cannot swap in its own keys.
 *
 * Facade re-exporting all device-linking modules under `./device-linking/`.
 */
export { openApproval, sealApproval } from "./device-linking/approval-crypto";
export {
  approveLinkPending,
  approveLinkWithMik,
  checkCosignRequest,
  cosignLink,
  inspectLink,
  startCosign,
  verifiedOwnChain,
} from "./device-linking/approver";
export {
  changePolicyWithMik,
  checkRemovalCosign,
  cosignRemoval,
  policyNeedsRecoveryCode,
  renameDevice,
  startRemovalCosign,
  strengthenPolicyWithDsk,
  vetoDevice,
} from "./device-linking/device-management";
export { completeLink, pollLink, startLink } from "./device-linking/new-device";
export {
  encodeLinkQr,
  linkFingerprint,
  linkSafetyCode,
  parseLinkQr,
} from "./device-linking/qr";
export {
  DeviceLinkError,
  FALLBACK_LINKED_DEVICE_NAME,
  LINK_QR_PREFIX,
  LINK_QR_PREFIX_V2,
  samePolicy,
  type ApprovalPayload,
  type ApproverDeps,
  type CompletedLink,
  type ContactTrustEntry,
  type CosignCheck,
  type DeviceBundlePayload,
  type LinkQr,
  type PendingUskReconcileResult,
  type PollOutcome,
  type RemovalCosignCheck,
  type RemovalCosignRequest,
  type ScannedLink,
  type StartedLink,
  type UskRotatedEvent,
} from "./device-linking/types";
export {
  reconcilePendingUsk,
  revokeDeviceWithMik,
  rotateUskWithRecoveryCode,
} from "./device-linking/usk-rotation";
