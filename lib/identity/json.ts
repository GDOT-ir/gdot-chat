/** Hex/JSON form of a device list (test vectors, debugging). Bytes are lower-case hex. */
import { bytesToHex, hexToBytes } from "./bytes";
import type { DeviceEntry, DeviceList, DevicePolicy, ListSigner } from "./types";

export type DeviceEntryJson = {
  deviceId: string;
  identityKey: string;
  dskPublic: string;
  dskCert: { kind: "MIK"; sig: string } | { kind: "ENDORSED"; endorserDeviceId: string; sig: string };
  hwLevel: DeviceEntry["hwLevel"];
  state: DeviceEntry["state"];
  addedInVersion: number;
  activatesAt: number | null;
  encName: string;
};

export type DeviceListJson = {
  accountId: string;
  version: number;
  prevHash: string;
  issuedAt: number;
  mikPublic: string;
  uskPublic: string;
  uskCertSig: string;
  policy: DevicePolicy;
  devices: DeviceEntryJson[];
  removed: DeviceList["removed"];
};

export function deviceListToJson(l: DeviceList): DeviceListJson {
  return {
    accountId: l.accountId,
    version: l.version,
    prevHash: bytesToHex(l.prevHash),
    issuedAt: l.issuedAt,
    mikPublic: bytesToHex(l.mikPublic),
    uskPublic: bytesToHex(l.uskPublic),
    uskCertSig: bytesToHex(l.uskCertSig),
    policy: { ...l.policy },
    devices: l.devices.map((d) => ({
      deviceId: d.deviceId,
      identityKey: bytesToHex(d.identityKey),
      dskPublic: bytesToHex(d.dskPublic),
      dskCert:
        d.dskCert.kind === "MIK"
          ? { kind: "MIK", sig: bytesToHex(d.dskCert.sig) }
          : { kind: "ENDORSED", endorserDeviceId: d.dskCert.endorserDeviceId, sig: bytesToHex(d.dskCert.sig) },
      hwLevel: d.hwLevel,
      state: d.state,
      addedInVersion: d.addedInVersion,
      activatesAt: d.activatesAt,
      encName: bytesToHex(d.encName),
    })),
    removed: l.removed.map((r) => ({ ...r })),
  };
}

export function deviceListFromJson(j: DeviceListJson): DeviceList {
  return {
    accountId: j.accountId,
    version: j.version,
    prevHash: hexToBytes(j.prevHash),
    issuedAt: j.issuedAt,
    mikPublic: hexToBytes(j.mikPublic),
    uskPublic: hexToBytes(j.uskPublic),
    uskCertSig: hexToBytes(j.uskCertSig),
    policy: { ...j.policy },
    devices: j.devices.map((d) => ({
      deviceId: d.deviceId,
      identityKey: hexToBytes(d.identityKey),
      dskPublic: hexToBytes(d.dskPublic),
      dskCert:
        d.dskCert.kind === "MIK"
          ? { kind: "MIK", sig: hexToBytes(d.dskCert.sig) }
          : { kind: "ENDORSED", endorserDeviceId: d.dskCert.endorserDeviceId, sig: hexToBytes(d.dskCert.sig) },
      hwLevel: d.hwLevel,
      state: d.state,
      addedInVersion: d.addedInVersion,
      activatesAt: d.activatesAt,
      encName: hexToBytes(d.encName),
    })),
    removed: j.removed.map((r) => ({ ...r })),
  };
}

export type ListSignerJson = ListSigner;
