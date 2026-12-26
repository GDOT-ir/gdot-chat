/**
 * Server-E2E harness for Phase 1 identity (step 6+): a MIK account owner that signs its own
 * device lists, and phones whose identity key is hardware-wrapped and whose DSK lives in a
 * (simulated) hardware backend. Phones log in ONLY with the challenge-response login — no
 * password exists anywhere. Every account / phone is fresh (isolated fixtures).
 */
import { ApiClient } from "@/lib/api/api-client";
import { AccountsApi, type DeviceBundlePayload } from "@/lib/api/accounts-api";
import type { AuthResult } from "@/lib/api/api-types";
import { AuthApi } from "@/lib/api/auth-api";
import { challengeLogin, type ChallengeSigner } from "@/lib/auth/challenge-login";
import { bytesToBase64 } from "@/lib/crypto/encoding";
import { ensureSignalInitialized } from "@/lib/crypto/init-signal";
import { LibSignalAdapter } from "@/lib/crypto/libsignal-adapter";
import { encodeDeviceList, encodeSignedDeviceList } from "@/lib/identity/codec";
import { dskCertMessage, dskEndorseMessage, listHash, listSigMessage, uskCertMessage } from "@/lib/identity/hash";
import { DSK_ALIAS, HardwareKeys } from "@/lib/identity/hardware-keys";
import { HardwareWrappedCryptoKeyStore, IdentityKeyProtector } from "@/lib/identity/identity-key-protector";
import { ed25519PublicFromSeed, signEd25519 } from "@/lib/identity/signatures";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import { PENDING_WINDOW_MS } from "@/lib/identity/transition";
import { DEFAULT_POLICY, type DeviceEntry, type DeviceList, type HwLevel, type RemovedEntry } from "@/lib/identity/types";
import { MemoryAuthStore } from "@/lib/session/memory-auth-store";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";
import { createPhoneStores } from "@/lib/test/memory-phone";
import { createClientStack, uniqueUsername, type ClientStack } from "@/lib/test/server-e2e/client-stack";

export const LOGIN_ORIGIN_DEFAULT = "gdot-chat";
const rnd = (n: number) => crypto.getRandomValues(new Uint8Array(n));

/** A phone before it is on any list: fresh stores, hardware keys, Signal identity + bundle, DSK. */
export async function newMikPhone(opts?: {
  /** Use these device keys (e.g. a software-only facade for an "old build" phone). */
  hardwareKeys?: HardwareKeys;
}) {
  await ensureSignalInitialized();
  const native = new MemoryNativeKeyBackend("STRONGBOX");
  const hardwareKeys = opts?.hardwareKeys ?? new HardwareKeys({ native, software: new SoftwareKeyBackend(new MemorySecretStorage()) });
  const stores = createPhoneStores();
  const cryptoKeyStore = new HardwareWrappedCryptoKeyStore(stores.cryptoKeyStore, new IdentityKeyProtector(hardwareKeys));
  const engine = new LibSignalAdapter(stores.identityStore, cryptoKeyStore, stores.sessionStore);
  const id = await engine.generateIdentityKeyPair();
  const registrationId = await engine.generateRegistrationId();
  const spk = await engine.generateSignedPreKey(id, 1);
  const otks = await engine.generatePreKeys(1, 30);
  const kybers = [await engine.generateKyberPreKey(id, 1, true)];
  for (let i = 0; i < 10; i++) kybers.push(await engine.generateKyberPreKey(id, 2 + i, false));
  await cryptoKeyStore.saveIdentityPrivateKey(id.privateKey);
  await cryptoKeyStore.saveSignedPreKey(spk);
  await cryptoKeyStore.saveOneTimePreKeys(otks);
  await cryptoKeyStore.saveKyberPreKeys(kybers);
  await cryptoKeyStore.setNextKyberPreKeyId(12);
  const dsk = await hardwareKeys.createSigningKey(DSK_ALIAS);
  const deviceId = crypto.randomUUID();
  const bundle: DeviceBundlePayload = {
    deviceId,
    registrationId,
    signedPreKey: { keyId: spk.keyId, publicKeyBase64: bytesToBase64(spk.publicKey), signatureBase64: bytesToBase64(spk.signature) },
    oneTimePreKeys: otks.map((k) => ({ keyId: k.keyId, publicKeyBase64: bytesToBase64(k.publicKey) })),
    kyberPreKeys: kybers.map((k) => ({
      keyId: k.keyId,
      publicKeyBase64: bytesToBase64(k.publicKey),
      signatureBase64: bytesToBase64(k.signature),
      isLastResort: k.isLastResort,
    })),
  };
  return {
    deviceId,
    registrationId,
    identityKey: id.publicKey,
    dskPublic: dsk.publicKey,
    hwLevel: dsk.level as HwLevel,
    native,
    hardwareKeys,
    stores,
    cryptoKeyStore,
    bundle,
  };
}
export type MikPhone = Awaited<ReturnType<typeof newMikPhone>>;

/** The same phone after an app update that brings a new HardwareKeys facade (same stored data). */
export function withHardwareKeys(p: MikPhone, hardwareKeys: HardwareKeys): MikPhone {
  return {
    ...p,
    hardwareKeys,
    cryptoKeyStore: new HardwareWrappedCryptoKeyStore(p.stores.cryptoKeyStore, new IdentityKeyProtector(hardwareKeys)),
  };
}

/** The signer the app uses: identity key unwrapped from hardware, DSK signs in hardware. */
export function phoneSigner(p: MikPhone, expectedOrigin = LOGIN_ORIGIN_DEFAULT): ChallengeSigner {
  return {
    deviceId: p.deviceId,
    identityPrivateKey: () => p.cryptoKeyStore.getIdentityPrivateKey(),
    hardwareKeys: p.hardwareKeys,
    expectedOrigin,
  };
}

/** A MIK account owner that builds, signs and submits its own device lists. */
export function newMikAccount(baseUrl?: string) {
  const accountId = crypto.randomUUID();
  const mik = rnd(32);
  const usk = rnd(32);
  const username = uniqueUsername("mik");
  const anon = new AccountsApi(new ApiClient(new MemoryAuthStore(), baseUrl));
  let prevBody: Uint8Array | null = null;
  let lastIssued = 0;
  let version = 0;
  let devices: DeviceEntry[] = [];
  let removed: RemovedEntry[] = [];

  const fields = (p: MikPhone) => ({ accountId, deviceId: p.deviceId, dskPublic: p.dskPublic, identityKey: p.identityKey, hwLevel: p.hwLevel });

  function body(next: { devices: DeviceEntry[]; removed?: RemovedEntry[]; issuedAt?: number }) {
    lastIssued = next.issuedAt ?? Math.max(Date.now(), lastIssued + 1);
    const list: DeviceList = {
      accountId,
      version: version + 1,
      prevHash: prevBody ? listHash(prevBody) : new Uint8Array(32),
      issuedAt: lastIssued,
      mikPublic: ed25519PublicFromSeed(mik),
      uskPublic: ed25519PublicFromSeed(usk),
      uskCertSig: signEd25519(mik, uskCertMessage(accountId, ed25519PublicFromSeed(usk))),
      policy: DEFAULT_POLICY,
      devices: next.devices,
      removed: next.removed ?? [],
    };
    return { list, bytes: encodeDeviceList(list) };
  }
  function commit(b: ReturnType<typeof body>) {
    prevBody = b.bytes;
    version = b.list.version;
    devices = b.list.devices;
    removed = b.list.removed;
  }

  const acct = {
    accountId,
    username,
    mikPublic: ed25519PublicFromSeed(mik),
    uskPublic: ed25519PublicFromSeed(usk),
    uskSeed: usk,
    get version() {
      return version;
    },
    get devices() {
      return devices;
    },
    /** v1: create the account with `first` as its only (MIK-certified, ACTIVE) device. */
    async create(first: MikPhone) {
      const entry: DeviceEntry = {
        deviceId: first.deviceId,
        identityKey: first.identityKey,
        dskPublic: first.dskPublic,
        dskCert: { kind: "MIK", sig: signEd25519(mik, dskCertMessage(fields(first))) },
        hwLevel: first.hwLevel,
        state: "ACTIVE",
        addedInVersion: 1,
        activatesAt: null,
        encName: rnd(24),
      };
      const b = body({ devices: [entry] });
      const wire = bytesToBase64(encodeSignedDeviceList(b.bytes, { kind: "MIK" }, [signEd25519(mik, listSigMessage(b.bytes))]));
      const res = await anon.createAccount({ username, signedDeviceListBase64: wire, device: first.bundle });
      commit(b);
      return res;
    },
    /** QR-style add: `by` (an active phone) endorses `p` with its hardware DSK → PENDING for 48h. */
    async addPending(p: MikPhone, by: MikPhone) {
      const issuedAt = Math.max(Date.now(), lastIssued + 1);
      const sig = await by.hardwareKeys.sign(DSK_ALIAS, dskEndorseMessage({ ...fields(p), endorserDeviceId: by.deviceId }));
      const entry: DeviceEntry = {
        deviceId: p.deviceId,
        identityKey: p.identityKey,
        dskPublic: p.dskPublic,
        dskCert: { kind: "ENDORSED", endorserDeviceId: by.deviceId, sig },
        hwLevel: p.hwLevel,
        state: "PENDING",
        addedInVersion: version + 1,
        activatesAt: issuedAt + PENDING_WINDOW_MS,
        encName: rnd(24),
      };
      const b = body({ devices: [...devices, entry], removed, issuedAt });
      const listSig = await by.hardwareKeys.sign(DSK_ALIAS, listSigMessage(b.bytes));
      const wire = bytesToBase64(encodeSignedDeviceList(b.bytes, { kind: "DSK", deviceId: by.deviceId }, [listSig]));
      const res = await anon.submitDeviceList(accountId, { signedDeviceListBase64: wire, addedDevices: [p.bundle] });
      commit(b);
      return res;
    },
    /** MIK-signed list with arbitrary changes to the current devices / removals. */
    async submitMik(change: (cur: DeviceEntry[]) => { devices: DeviceEntry[]; removed?: RemovedEntry[] }, addedDevices?: DeviceBundlePayload[]) {
      const next = change(devices);
      const b = body({ devices: next.devices, removed: [...removed, ...(next.removed ?? [])] });
      const wire = bytesToBase64(encodeSignedDeviceList(b.bytes, { kind: "MIK" }, [signEd25519(mik, listSigMessage(b.bytes))]));
      const res = await anon.submitDeviceList(accountId, { signedDeviceListBase64: wire, addedDevices });
      commit(b);
      return res;
    },
    /** MIK-certified, instantly ACTIVE add (recovery / "set this phone up again"). */
    addActive(p: MikPhone) {
      const entry: DeviceEntry = {
        deviceId: p.deviceId,
        identityKey: p.identityKey,
        dskPublic: p.dskPublic,
        dskCert: { kind: "MIK", sig: signEd25519(mik, dskCertMessage(fields(p))) },
        hwLevel: p.hwLevel,
        state: "ACTIVE",
        addedInVersion: version + 1,
        activatesAt: null,
        encName: rnd(24),
      };
      return acct.submitMik((cur) => ({ devices: [...cur, entry] }), [p.bundle]);
    },
    /** MIK early activation of a pending device. */
    activate(p: MikPhone) {
      return acct.submitMik((cur) => ({ devices: cur.map((d) => (d.deviceId === p.deviceId ? { ...d, state: "ACTIVE" as const } : d)) }));
    },
    /** MIK revocation of a device. */
    revoke(p: MikPhone) {
      return acct.submitMik((cur) => ({
        devices: cur.filter((d) => d.deviceId !== p.deviceId),
        removed: [{ deviceId: p.deviceId, reason: "REVOKE" }],
      }));
    },
  };
  return acct;
}
export type MikAccount = ReturnType<typeof newMikAccount>;

/** Challenge login for a phone; returns the tokens (nothing stored). */
export function loginPhone(p: MikPhone, baseUrl?: string): Promise<AuthResult> {
  return challengeLogin(new AuthApi(new ApiClient(new MemoryAuthStore(), baseUrl)), phoneSigner(p));
}

/** Log a phone in (challenge-response) and build the full real client stack on it. */
export async function signInMikPhone(label: string, acct: MikAccount, p: MikPhone, opts?: { baseUrl?: string; ktPublicKey?: Uint8Array | null }) {
  const authStore = new MemoryAuthStore();
  const auth = await challengeLogin(new AuthApi(new ApiClient(authStore, opts?.baseUrl)), phoneSigner(p));
  await authStore.setTokens(auth);
  await p.stores.identityStore.saveLocalIdentity({
    userId: auth.userId,
    deviceId: auth.deviceId,
    username: acct.username,
    registrationId: p.registrationId,
    identityKeyPublic: p.identityKey,
  });
  // Like a real phone after setup / linking: its own identity record (it signs group membership
  // with its DSK). An empty USK blob is the app's "USK not on this phone yet" state.
  if (!(await p.stores.ownIdentityStore.get())) {
    await p.stores.ownIdentityStore.save({
      userId: auth.userId,
      deviceId: auth.deviceId,
      accountId: acct.accountId,
      mikPublic: acct.mikPublic,
      uskPublic: acct.uskPublic,
      uskPrivateWrapped: new Uint8Array(0),
      dskAlias: DSK_ALIAS,
      dskPublic: p.dskPublic,
      hwLevel: p.hwLevel,
      createdAt: Date.now(),
    });
  }
  const stack = await createClientStack(label, {
    baseUrl: opts?.baseUrl,
    existing: { stores: p.stores, authStore, auth, username: acct.username },
    hardwareKeys: p.hardwareKeys,
    ktPublicKey: opts?.ktPublicKey,
  });
  return stack as ClientStack;
}

/** New MIK account with one active phone, signed in. */
export async function newMikUser(label: string, opts?: { baseUrl?: string; ktPublicKey?: Uint8Array | null }) {
  const acct = newMikAccount(opts?.baseUrl);
  const phone = await newMikPhone();
  await acct.create(phone);
  const stack = await signInMikPhone(label, acct, phone, opts);
  return { acct, phone, stack };
}
