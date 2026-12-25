import { x25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha256";
import { randomBytes } from "@noble/hashes/utils";
import type { AccountsApi } from "@/lib/api/accounts-api";
import type { AuthResult } from "@/lib/api/api-types";
import type { AuthApi } from "@/lib/api/auth-api";
import type { LinkSessionsApi } from "@/lib/api/link-sessions-api";
import { challengeLogin } from "@/lib/auth/challenge-login";
import { base64ToBytes, bytesToBase64 } from "@/lib/crypto/encoding";
import type { ICryptoKeyStore } from "@/lib/db/crypto-key-store";
import type { IIdentityStore } from "@/lib/db/identity-store";
import { currentServerIdForQr } from "@/lib/servers/qr-binding";
import { USK_PRIVATE_AAD, prepareDevice, type SignalKeyGenerator } from "../account-setup";
import { bytesEqual, zeroize } from "../bytes";
import { decodeSignedDeviceList } from "../codec";
import { deriveDeviceListState } from "../device-list";
import type { IDeviceListStore } from "../device-list-store";
import { IDENTITY_WRAP_ALIAS, type HardwareKeys } from "../hardware-keys";
import type { IOwnIdentityStore, OwnIdentity } from "../own-identity-store";
import { ed25519PublicFromSeed } from "../signatures";
import { HW_LEVEL_CODES } from "../types";
import { openApproval } from "./approval-crypto";
import { encodeLinkQr, linkFingerprint, linkSafetyCode } from "./qr";
import { DeviceLinkError, type CompletedLink, type PollOutcome, type StartedLink } from "./types";

/** New device: fresh keys (DSK in hardware, Signal identity, prekeys), open a link session. */
export async function startLink(opts: {
  linkApi: Pick<LinkSessionsApi, "create">;
  engine: SignalKeyGenerator;
  hardwareKeys: HardwareKeys;
  deviceName: string;
  otkCount?: number;
}): Promise<StartedLink> {
  const device = await prepareDevice({ engine: opts.engine, hardwareKeys: opts.hardwareKeys, otkCount: opts.otkCount });
  const secret = randomBytes(32);
  const ephemeralPrivate = x25519.utils.randomSecretKey();
  const ephemeralPublic = x25519.getPublicKey(ephemeralPrivate);
  const res = await opts.linkApi.create({
    secretHashBase64: bytesToBase64(sha256(secret)),
    ephemeralPublicBase64: bytesToBase64(ephemeralPublic),
    identityKeyBase64: bytesToBase64(device.keys.identityKey),
    dskPublicBase64: bytesToBase64(device.keys.dskPublic),
    hwLevel: HW_LEVEL_CODES[device.keys.hwLevel],
    device: device.bundle,
  });
  const fingerprint = linkFingerprint({ ...device.keys, ephemeralPublic });
  return {
    linkId: res.linkId,
    expiresAt: Date.parse(res.expiresAt),
    qr: encodeLinkQr({ linkId: res.linkId, secret, ephemeralPublic, fingerprint, name: opts.deviceName }, currentServerIdForQr()),
    safetyCode: linkSafetyCode(fingerprint),
    secret,
    ephemeralPrivate,
    device,
    deviceName: opts.deviceName,
  };
}

export async function pollLink(linkApi: Pick<LinkSessionsApi, "result">, started: Pick<StartedLink, "linkId" | "secret">): Promise<PollOutcome> {
  let r;
  try {
    r = await linkApi.result(started.linkId, bytesToBase64(started.secret));
  } catch (e) {
    const status = (e as { status?: number })?.status;
    if (status === 404 || status === 410) throw new DeviceLinkError("EXPIRED", "This link code expired. Start again.");
    throw e;
  }
  if (r.status === "approved") {
    if (!r.userId || !r.approvalCiphertextBase64) throw new DeviceLinkError("BAD_APPROVAL", "The approval is missing.");
    return { status: "approved", userId: r.userId, sealed: base64ToBytes(r.approvalCiphertextBase64) };
  }
  return { status: r.status };
}

/**
 * New device, after approval: decrypt the payload, log in with the new keys, fetch and verify
 * the account's chain (pinned to the MIK from the payload), check that it lists THIS device
 * with THESE keys, then persist everything. Nothing is written before the checks pass.
 */
export async function completeLink(opts: {
  started: StartedLink;
  outcome: Extract<PollOutcome, { status: "approved" }>;
  authApi: Pick<AuthApi, "createChallenge" | "verifyChallenge">;
  /** Must be authenticated with the tokens this function sets via `setTokens` (reads the chain). */
  accountsApi: Pick<AccountsApi, "getDeviceLists">;
  setTokens: (auth: AuthResult) => Promise<void>;
  hardwareKeys: HardwareKeys;
  identityStore: IIdentityStore;
  cryptoKeyStore: ICryptoKeyStore;
  ownIdentityStore: IOwnIdentityStore;
  deviceListStore: IDeviceListStore;
  loginOrigin: string;
  now?: () => number;
}): Promise<CompletedLink> {
  const now = opts.now ?? Date.now;
  const { started, outcome } = opts;
  const payload = openApproval(started.linkId, started.secret, started.ephemeralPrivate, outcome.sealed);
  if (payload.userId !== outcome.userId) throw new DeviceLinkError("WRONG_ACCOUNT", "The approval is for a different account.");
  const device = started.device;
  const identityPrivate = device.identity.privateKey;

  const auth = await challengeLogin(opts.authApi, {
    deviceId: device.deviceId,
    identityPrivateKey: async () => identityPrivate.slice(),
    hardwareKeys: opts.hardwareKeys,
    dskAlias: device.dskAlias,
    expectedOrigin: opts.loginOrigin,
  });
  if (auth.userId !== payload.userId || auth.deviceId !== device.deviceId)
    throw new DeviceLinkError("WRONG_ACCOUNT", "The server signed this device into a different account.");
  await opts.setTokens(auth);

  const mikPublic = base64ToBytes(payload.mikPublicBase64);
  const dtos = await opts.accountsApi.getDeviceLists(payload.userId, 1);
  const chain = dtos.map((d) => decodeSignedDeviceList(base64ToBytes(d.signedDeviceListBase64)));
  const state = deriveDeviceListState(chain, { now, pinnedMik: mikPublic });
  if (!state.ok) throw new DeviceLinkError("CHAIN_INVALID", `The account's device list does not verify (${state.code}).`);
  if (state.list.accountId !== payload.accountId) throw new DeviceLinkError("WRONG_ACCOUNT", "The device list belongs to another account.");
  const me = state.devices.find((d) => d.deviceId === device.deviceId);
  if (!me || !bytesEqual(me.identityKey, device.keys.identityKey) || !bytesEqual(me.dskPublic, device.keys.dskPublic))
    throw new DeviceLinkError("NOT_IN_LIST", "This device is not in the account's device list.");

  let uskPrivateWrapped: Uint8Array = new Uint8Array(0);
  if (payload.uskSeedBase64) {
    const seed = base64ToBytes(payload.uskSeedBase64);
    try {
      if (!bytesEqual(ed25519PublicFromSeed(seed), state.list.uskPublic))
        throw new DeviceLinkError("BAD_APPROVAL", "The approval carried a key that does not belong to this account.");
      uskPrivateWrapped = await opts.hardwareKeys.wrap(IDENTITY_WRAP_ALIAS, seed, USK_PRIVATE_AAD);
    } finally {
      zeroize(seed);
    }
  }

  // GC-17: the row first — the private key is a column of it, and saving it throws without one.
  await opts.identityStore.saveLocalIdentity({
    userId: payload.userId,
    deviceId: device.deviceId,
    username: payload.username,
    registrationId: device.registrationId,
    identityKeyPublic: device.identity.publicKey,
  });
  await opts.cryptoKeyStore.saveIdentityPrivateKey(identityPrivate);
  await opts.cryptoKeyStore.saveSignedPreKey(device.signedPreKey);
  await opts.cryptoKeyStore.saveOneTimePreKeys(device.oneTimePreKeys);
  await opts.cryptoKeyStore.setNextOtkKeyId(device.oneTimePreKeys[device.oneTimePreKeys.length - 1]!.keyId + 1);
  if (device.kyberPreKeys && device.kyberPreKeys.length > 0) {
    await opts.cryptoKeyStore.saveKyberPreKeys?.(device.kyberPreKeys);
    await opts.cryptoKeyStore.setNextKyberPreKeyId?.(device.kyberPreKeys[device.kyberPreKeys.length - 1]!.keyId + 1);
  }
  const own: OwnIdentity = {
    userId: payload.userId,
    deviceId: device.deviceId,
    accountId: state.list.accountId,
    mikPublic: state.list.mikPublic,
    uskPublic: state.list.uskPublic,
    uskPrivateWrapped,
    dskAlias: device.dskAlias,
    dskPublic: device.dsk.publicKey,
    hwLevel: device.dsk.level,
    createdAt: now(),
  };
  await opts.ownIdentityStore.save(own);
  for (const s of chain) await opts.deviceListStore.save(payload.userId, s, now());
  zeroize(started.ephemeralPrivate, started.secret);
  let pendingWindowHours: number | null = null;
  if (me.effectiveState === "PENDING" && me.activatesAt !== null) {
    const addedList = chain.find((s) => s.list.version === me.addedInVersion);
    pendingWindowHours = addedList
      ? Math.round((me.activatesAt - addedList.list.issuedAt) / 3_600_000)
      : state.list.policy.pendingWindowHours;
  }
  return {
    auth,
    own,
    state: me.effectiveState,
    activatesAt: me.effectiveState === "PENDING" ? me.activatesAt : null,
    pendingWindowHours,
    contacts: payload.contacts,
  };
}
