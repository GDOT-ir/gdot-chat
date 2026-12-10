/**
 * Step 9 unit fixtures: MIK accounts whose signed device-list chains are built in memory (no
 * Signal engine, no server), plus a fake `accountsApi.getDeviceLists` that pages like the real
 * endpoint (limit 100) and can be told to lie (serve another MIK's chain, a broken version, …).
 * Every call creates fresh keys and ids.
 */
import { randomUUID } from "node:crypto";

import { randomBytes } from "@noble/hashes/utils";

import type { StoredDeviceListDto } from "@/lib/api/accounts-api";
import { bytesToBase64 } from "@/lib/crypto/encoding";
import { encodeSignedDeviceList } from "@/lib/identity/codec";
import { genesisDeviceList, mikAddDevice, mikRekeyDevice, mikRevokeDevice, mikSetPolicy, sealDeviceName, type DeviceKeys } from "@/lib/identity/device-list";
import { listHash } from "@/lib/identity/hash";
import { deriveMik, type Mik } from "@/lib/identity/mik";
import type { OwnIdentity } from "@/lib/identity/own-identity-store";
import { generateRecoveryEntropy } from "@/lib/identity/recovery-code";
import { p256PublicFromPrivate } from "@/lib/identity/signatures";
import type { DevicePolicy, SignedDeviceList } from "@/lib/identity/types";
import { certifyUsk, generateUsk, type Usk } from "@/lib/identity/usk";

export function fakeDevice(): DeviceKeys {
  return {
    deviceId: randomUUID(),
    identityKey: new Uint8Array([0x05, ...randomBytes(32)]),
    dskPublic: p256PublicFromPrivate(randomBytes(32)),
    hwLevel: "SE",
  };
}

export type FakeAccount = {
  userId: string;
  mik: Mik;
  usk: Usk;
  chain: SignedDeviceList[];
  devices: DeviceKeys[];
  addDevice(d?: DeviceKeys): DeviceKeys;
  revoke(deviceId: string): void;
  /** Round 9: MIK-signed policy change. */
  setPolicy(policy: DevicePolicy): void;
  /** MIK identity-key rotation of one device (step 10); returns the new identity key. */
  rekey(deviceId: string): Uint8Array;
  latest(): SignedDeviceList;
};

let clock = Date.now();
const tick = () => ++clock;

/** A fresh MIK account with `n` ACTIVE devices (v1 + one MIK add per extra device). */
export async function fakeAccount(n = 1, opts: { userId?: string } = {}): Promise<FakeAccount> {
  const mik = await deriveMik(generateRecoveryEntropy());
  const usk = generateUsk();
  const userId = opts.userId ?? randomUUID();
  const account = { accountId: userId, mikPublic: mik.publicKey, uskPublic: usk.publicKey, uskCertSig: certifyUsk(mik, userId, usk.publicKey) };
  const first = fakeDevice();
  const acct: FakeAccount = {
    userId,
    mik,
    usk,
    chain: [genesisDeviceList({ mik, account, device: first, encName: sealDeviceName(usk.seed, first.deviceId, "one"), issuedAt: tick() }).signed],
    devices: [first],
    latest() {
      return this.chain[this.chain.length - 1]!;
    },
    addDevice(d = fakeDevice()) {
      this.chain.push(mikAddDevice({ mik, prev: this.latest(), device: d, encName: sealDeviceName(usk.seed, d.deviceId, "dev"), issuedAt: tick() }).signed);
      this.devices.push(d);
      return d;
    },
    revoke(deviceId: string) {
      this.chain.push(mikRevokeDevice({ mik, prev: this.latest(), deviceId, issuedAt: tick() }).signed);
      this.devices = this.devices.filter((x) => x.deviceId !== deviceId);
    },
    setPolicy(policy: DevicePolicy) {
      this.chain.push(mikSetPolicy({ mik, prev: this.latest(), policy, issuedAt: tick() }).signed);
    },
    rekey(deviceId: string) {
      const identityKey = new Uint8Array([0x05, ...randomBytes(32)]);
      this.chain.push(mikRekeyDevice({ mik, prev: this.latest(), deviceId, identityKey, issuedAt: tick() }).signed);
      this.devices = this.devices.map((x) => (x.deviceId === deviceId ? { ...x, identityKey } : x));
      return identityKey;
    },
  };
  for (let i = 1; i < n; i++) acct.addDevice();
  return acct;
}

export function toDto(s: SignedDeviceList): StoredDeviceListDto {
  return {
    version: s.list.version,
    listHashBase64: bytesToBase64(listHash(s.body)),
    signedDeviceListBase64: bytesToBase64(encodeSignedDeviceList(s.body, s.signer, s.sigs)),
    issuedAt: s.list.issuedAt,
  };
}

/** Fake server: serves each account's chain; `override` replaces what it serves for one user. */
export function fakeListServer(...accounts: FakeAccount[]) {
  const byId = new Map(accounts.map((a) => [a.userId, a]));
  const overrides = new Map<string, SignedDeviceList[]>();
  const calls: { userId: string; fromVersion: number }[] = [];
  let failing = false;
  return {
    calls,
    add(a: FakeAccount) {
      byId.set(a.userId, a);
    },
    override(userId: string, chain: SignedDeviceList[] | null) {
      if (chain) overrides.set(userId, chain);
      else overrides.delete(userId);
    },
    setFailing(v: boolean) {
      failing = v;
    },
    accountsApi: {
      getDeviceLists: async (userId: string, fromVersion = 1): Promise<StoredDeviceListDto[]> => {
        calls.push({ userId, fromVersion });
        if (failing) throw new Error("network request failed");
        const chain = overrides.get(userId) ?? byId.get(userId)?.chain ?? [];
        return chain.filter((s) => s.list.version >= fromVersion).slice(0, 100).map(toDto);
      },
    },
  };
}

/** OwnIdentity for `acct` on `deviceId` (USK seed stays with the caller; wrap with HardwareKeys). */
export function ownIdentityOf(acct: FakeAccount, deviceId: string, uskPrivateWrapped: Uint8Array = new Uint8Array(0)): OwnIdentity {
  return {
    userId: acct.userId,
    deviceId,
    accountId: acct.userId,
    mikPublic: acct.mik.publicKey,
    uskPublic: acct.usk.publicKey,
    uskPrivateWrapped,
    dskAlias: `gdot.dsk.${deviceId.slice(0, 6)}`,
    dskPublic: p256PublicFromPrivate(randomBytes(32)),
    hwLevel: "STRONGBOX",
    createdAt: Date.now(),
  };
}
