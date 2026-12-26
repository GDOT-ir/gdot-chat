import { describe, expect, it } from "vitest";
import { textToBytes } from "@/lib/crypto/encoding";
import {
  BeaconReplayCache,
  buildSignedBeacon,
  buildSignedBeaconCert,
  buildSignedNsdTxt,
  certHashHex16,
  createBeaconKeyPair,
  IpTokenBucketLimiter,
  MAX_BEACON_BYTES,
  MAX_CERT_BYTES,
  MAX_CERT_LIFETIME_SECONDS,
  parseAndVerifyBeacon,
  parseAndVerifyBeaconCert,
  TrustedDeviceDirectory,
  verifyNsdTxt,
} from "./mesh-beacon";
import { p256 } from "@noble/curves/p256";
import { fastSha256 } from "@/lib/crypto/fast-crypto";

const USER_ALICE = "11111111-1111-4111-8111-111111111111";
const DEV_ALICE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const USER_BOB = "22222222-2222-4222-8222-222222222222";
const DEV_BOB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const USER_STRANGER = "99999999-9999-4999-8999-999999999999";
const DEV_STRANGER = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

function signRaw(priv: Uint8Array, msg: Uint8Array): Uint8Array {
  return p256.sign(fastSha256(msg), priv, { lowS: true, prehash: false }).toCompactRawBytes();
}

describe("GDOTMESH2 beacons & GDOTMBC2 MIK-bound certs (SEC-59)", () => {
  it("builds and verifies a valid cert chain, UDP beacon, and NSD TXT within byte limits", async () => {
    const nowSec = 1_700_000_100;
    const local = createBeaconKeyPair();
    const remote = createBeaconKeyPair();
    const dsk = createBeaconKeyPair();

    const cert = await buildSignedBeaconCert({
      beaconPublicKey: remote.publicKey,
      dskPublicKey: dsk.publicKey,
      signWithDsk: (b) => signRaw(dsk.privateKey, b),
      userId: USER_ALICE,
      deviceId: DEV_ALICE,
      issuedAtSec: nowSec - 10,
      expiresAtSec: nowSec + MAX_CERT_LIFETIME_SECONDS - 10,
    });
    const certBytes = textToBytes(cert).length;
    expect(certBytes).toBeLessThanOrEqual(MAX_CERT_BYTES);

    const hash = certHashHex16(cert);
    const beacon = buildSignedBeacon(remote, 45678, true, hash, nowSec);
    const beaconBytes = textToBytes(beacon).length;
    expect(beaconBytes).toBeLessThanOrEqual(MAX_BEACON_BYTES);

    const replay = new BeaconReplayCache();
    const parsedBeacon = parseAndVerifyBeacon(beacon, local.peerId, nowSec, replay);
    expect(parsedBeacon?.peerId).toBe(remote.peerId);
    expect(parsedBeacon?.certHashHex16).toBe(hash);
    expect(parseAndVerifyBeacon(beacon, local.peerId, nowSec, replay)).toBeNull(); // replay

    const parsedCert = parseAndVerifyBeaconCert(cert, {
      nowSec,
      expectedPeerId: remote.peerId,
      expectedBeaconPublicKey: remote.publicKey,
      expectedCertHashHex16: hash,
    });
    expect(parsedCert).not.toBeNull();

    const dir = new TrustedDeviceDirectory();
    dir.replaceSnapshot([USER_ALICE], [{ userId: USER_ALICE, deviceId: DEV_ALICE, dskPublic: dsk.publicKey }]);
    expect(dir.evaluate(parsedCert!)).toBe("TRUSTED");

    const txt = buildSignedNsdTxt(remote, hash, nowSec);
    expect(verifyNsdTxt(txt, remote.peerId, local.peerId, nowSec)).toEqual({
      peerId: remote.peerId,
      certHashHex16: hash,
    });
    expect(verifyNsdTxt({ ...txt, ch: "0000000000000000" }, remote.peerId, local.peerId, nowSec)).toBeNull();
  });

  it("rejects expired certs, >24h lifetime, rogue DSK, revoked device, wrong ids, and key mismatch", async () => {
    const nowSec = 1_700_000_100;
    const beacon = createBeaconKeyPair();
    const otherBeacon = createBeaconKeyPair();
    const goodDsk = createBeaconKeyPair();
    const rogueDsk = createBeaconKeyPair();

    const expired = await buildSignedBeaconCert({
      beaconPublicKey: beacon.publicKey,
      dskPublicKey: goodDsk.publicKey,
      signWithDsk: (b) => signRaw(goodDsk.privateKey, b),
      userId: USER_ALICE,
      deviceId: DEV_ALICE,
      issuedAtSec: nowSec - 7200,
      expiresAtSec: nowSec - 1,
    });
    expect(parseAndVerifyBeaconCert(expired, { nowSec })).toBeNull();

    await expect(
      buildSignedBeaconCert({
        beaconPublicKey: beacon.publicKey,
        dskPublicKey: goodDsk.publicKey,
        signWithDsk: (b) => signRaw(goodDsk.privateKey, b),
        userId: USER_ALICE,
        deviceId: DEV_ALICE,
        issuedAtSec: nowSec,
        expiresAtSec: nowSec + MAX_CERT_LIFETIME_SECONDS + 1,
      }),
    ).rejects.toThrow();

    const dir = new TrustedDeviceDirectory();
    dir.replaceSnapshot(
      [USER_ALICE, USER_BOB],
      [{ userId: USER_ALICE, deviceId: DEV_ALICE, dskPublic: goodDsk.publicKey }],
    );

    const rogueCert = await buildSignedBeaconCert({
      beaconPublicKey: beacon.publicKey,
      dskPublicKey: rogueDsk.publicKey,
      signWithDsk: (b) => signRaw(rogueDsk.privateKey, b),
      userId: USER_ALICE,
      deviceId: DEV_ALICE,
      issuedAtSec: nowSec - 5,
      expiresAtSec: nowSec + 3600,
    });
    expect(dir.evaluate(parseAndVerifyBeaconCert(rogueCert, { nowSec })!)).toBe("REJECTED");

    const revokedCert = await buildSignedBeaconCert({
      beaconPublicKey: beacon.publicKey,
      dskPublicKey: rogueDsk.publicKey,
      signWithDsk: (b) => signRaw(rogueDsk.privateKey, b),
      userId: USER_BOB,
      deviceId: DEV_BOB,
      issuedAtSec: nowSec - 5,
      expiresAtSec: nowSec + 3600,
    });
    expect(dir.evaluate(parseAndVerifyBeaconCert(revokedCert, { nowSec })!)).toBe("REJECTED");

    const wrongDevCert = await buildSignedBeaconCert({
      beaconPublicKey: beacon.publicKey,
      dskPublicKey: goodDsk.publicKey,
      signWithDsk: (b) => signRaw(goodDsk.privateKey, b),
      userId: USER_ALICE,
      deviceId: DEV_BOB,
      issuedAtSec: nowSec - 5,
      expiresAtSec: nowSec + 3600,
    });
    expect(dir.evaluate(parseAndVerifyBeaconCert(wrongDevCert, { nowSec })!)).toBe("REJECTED");

    expect(
      parseAndVerifyBeaconCert(wrongDevCert, {
        nowSec,
        expectedBeaconPublicKey: otherBeacon.publicKey,
      }),
    ).toBeNull();
  });

  it("quarantines unknown senders instead of trusting or rejecting them", async () => {
    const nowSec = 1_700_000_100;
    const beacon = createBeaconKeyPair();
    const dsk = createBeaconKeyPair();
    const dir = new TrustedDeviceDirectory();
    dir.replaceSnapshot([USER_ALICE], []);

    const strangerCert = await buildSignedBeaconCert({
      beaconPublicKey: beacon.publicKey,
      dskPublicKey: dsk.publicKey,
      signWithDsk: (b) => signRaw(dsk.privateKey, b),
      userId: USER_STRANGER,
      deviceId: DEV_STRANGER,
      issuedAtSec: nowSec - 5,
      expiresAtSec: nowSec + 3600,
    });
    expect(dir.evaluate(parseAndVerifyBeaconCert(strangerCert, { nowSec })!)).toBe(
      "UNVERIFIED_UNKNOWN_SENDER",
    );
  });

  it("rejects legacy GDOTMESH1, tampered signatures, bad ports, and enforces IP rate limit", () => {
    const nowSec = 1_700_000_100;
    const local = createBeaconKeyPair();
    const remote = createBeaconKeyPair();
    const hash = "0123456789abcdef";

    expect(parseAndVerifyBeacon(`GDOTMESH1|${remote.peerId}|45678|0`, local.peerId, nowSec)).toBeNull();
    const valid = buildSignedBeacon(remote, 45678, false, hash, nowSec);
    expect(parseAndVerifyBeacon(valid.replace("45678", "45679"), local.peerId, nowSec)).toBeNull();
    expect(parseAndVerifyBeacon(buildSignedBeacon(remote, 45678, false, hash, nowSec - 500), local.peerId, nowSec)).toBeNull();

    const rl = new IpTokenBucketLimiter(256, 2, 0);
    expect(rl.tryAcquire("192.168.1.1", 1000)).toBe(true);
    expect(rl.tryAcquire("192.168.1.1", 1000)).toBe(true);
    expect(rl.tryAcquire("192.168.1.1", 1000)).toBe(false);
  });
});
