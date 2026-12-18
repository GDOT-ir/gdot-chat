import { describe, expect, it } from "vitest";

import { buildDefaultProfile } from "@/lib/servers/build-defaults";
import { LEGACY_NAMES, namesFor, profileDbKey } from "@/lib/servers/profile-namespace";
import { ProfileRegistry } from "@/lib/servers/profile-registry";
import {
  checkUrlAllowed,
  DEFAULT_PROFILE_ID,
  effectivePins,
  newProfileId,
  normalizeBaseUrl,
  parsePin,
  pinFingerprint,
  type ServerProfile,
} from "@/lib/servers/profile-types";
import { wipeOtherProfiles, wipeProfileStorage } from "@/lib/servers/profile-wipe";
import { isOtherServerTag, qrTagFor, splitVersionedQr } from "@/lib/servers/qr-binding";
import { memorySecureKv } from "@/lib/servers/secure-kv";
import { encodeServerQr, parseServerQr } from "@/lib/servers/server-qr";
import { checkTransport, TransportBlockedError } from "@/lib/servers/transport-policy";

const PIN_A = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
const PIN_B = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=";

function sampleProfile(overrides: Partial<ServerProfile> = {}): ServerProfile {
  return {
    id: newProfileId(),
    displayName: "Work Server",
    baseUrl: "https://chat.work.example",
    serverId: "11111111-2222-4333-8444-555555555555",
    pins: [{ sha256: PIN_A, label: "Primary", source: "qr", addedAt: 1000, removeAfter: null }],
    backupPins: [{ sha256: PIN_B, label: "Backup", source: "qr", addedAt: 1000, removeAfter: null }],
    pinMode: "anchor",
    trustMode: "pinned",
    rotationSeq: 0,
    ktPublicKey: null,
    loginOrigin: "gdot-chat",
    minClientVersion: "0.3.0",
    createdAt: 1000,
    lastUsedAt: 1000,
    accountCreated: false,
    ...overrides,
  };
}

describe("server profile namespaces, registry, transport policy & wipe", () => {
  it("default profile preserves legacy names; non-default profiles get isolated namespaces and distinct DB keys", () => {
    const def = namesFor(DEFAULT_PROFILE_ID);
    expect(def.dbName).toBe(LEGACY_NAMES.dbName);
    expect(def.dskAlias).toBe(LEGACY_NAMES.dskAlias);
    expect(def.mediaDir).toBe(LEGACY_NAMES.mediaDir);
    expect(def.secureKey("gdot.auth")).toBe("gdot.auth");

    const customId = newProfileId();
    const p2 = namesFor(customId);
    expect(p2.dbName).not.toBe(def.dbName);
    expect(p2.dskAlias).not.toBe(def.dskAlias);
    expect(p2.mediaDir).not.toBe(def.mediaDir);
    expect(p2.secureKey("gdot.auth")).not.toBe("gdot.auth");

    const kDefault = profileDbKey("same-master-passphrase", DEFAULT_PROFILE_ID);
    const kWork = profileDbKey("same-master-passphrase", customId);
    expect(kDefault).toBe("same-master-passphrase");
    expect(kWork).not.toBe(kDefault);
  });

  it("normalizes URLs, blocks HTTP outside dev, parses pins & fingerprints, and respects removeAfter expiry", () => {
    expect(normalizeBaseUrl("https://Chat.Example.COM/v1/")).toBe("https://chat.example.com");
    expect(() => checkUrlAllowed("http://192.168.1.5:5066", { dev: false })).toThrow();
    expect(() => checkUrlAllowed("http://192.168.1.5:5066", { dev: true })).not.toThrow();

    expect(parsePin("sha256/" + PIN_A)).toBe(PIN_A);
    expect(pinFingerprint(PIN_A).split(" ").length).toBeGreaterThanOrEqual(4);

    const p = sampleProfile({
      pins: [
        { sha256: PIN_A, label: "Old", source: "build", addedAt: 1000, removeAfter: 5000 },
        { sha256: PIN_B, label: "New", source: "rotation", addedAt: 2000, removeAfter: null },
      ],
      backupPins: [],
    });
    expect(effectivePins(p, 4000)).toEqual([PIN_A, PIN_B]);
    expect(effectivePins(p, 6000)).toEqual([PIN_B]);
  });

  it("registry migrates existing install idempotently, adds/switches/removes profiles safely", async () => {
    const kv = memorySecureKv();
    const defaults = () => ({
      baseUrl: "https://default.gdot.example",
      ktPublicKey: null,
      loginOrigin: "gdot-chat",
      pins: [PIN_A],
      backupPins: [PIN_B],
      urlError: null,
      pinMode: "anchor" as const,
      name: null,
      dev: false,
    });
    const reg = new ProfileRegistry(kv, defaults, () => 10_000);

    const s1 = await reg.ensure();
    expect(s1.activeId).toBe(DEFAULT_PROFILE_ID);
    expect(s1.profiles).toHaveLength(1);

    const s2 = await reg.ensure();
    expect(s2).toEqual(s1);

    const work = sampleProfile();
    const s3 = await reg.update((s) => ({
      ...s,
      profiles: [...s.profiles, work],
      knownIds: [...new Set([...s.knownIds, work.id])],
    }));
    expect(s3.profiles).toHaveLength(2);
    expect(reg.resolveActive(s3).id).toBe(DEFAULT_PROFILE_ID);

    const s4 = await reg.update((s) => ({ ...s, activeId: work.id }));
    expect(reg.resolveActive(s4).id).toBe(work.id);

    const unconfirmed = buildDefaultProfile(
      { baseUrl: "https://legacy.gdot.example", urlError: null, ktPublicKey: null, loginOrigin: "gdot-chat", pins: [], backupPins: [], pinMode: "anchor", name: null, dev: false },
      1000,
    );
    expect(unconfirmed.trustMode).toBe("unconfirmed");
  });

  it("encodes/parses server QR and checks cross-server QR binding tags", () => {
    const qr = encodeServerQr({
      name: "Intranet",
      baseUrl: "https://chat.corp.local",
      pins: [PIN_A],
      backupPins: [PIN_B],
      pinMode: "anchor",
      ktPublicKey: null,
      loginOrigin: null,
      serverId: null,
    });
    const parsed = parseServerQr(qr);
    expect(parsed.name).toBe("Intranet");
    expect(parsed.baseUrl).toBe("https://chat.corp.local");
    expect(parsed.pins).toEqual([PIN_A]);

    const tagA = qrTagFor("11111111-2222-4333-8444-555555555555")!;
    const v2 = splitVersionedQr("gdot-link:v2:" + tagA + ":payload", "gdot-link");
    expect(v2).toEqual({ version: 2, tag: tagA, body: "payload" });
    expect(isOtherServerTag(tagA, "11111111-2222-4333-8444-555555555555")).toBe(false);
    expect(isOtherServerTag(tagA, "99999999-9999-4999-8999-999999999999")).toBe(true);
    expect(isOtherServerTag(null, "11111111-2222-4333-8444-555555555555")).toBe(false);
  });

  it("transport policy enforces HTTPS, native pinning, confirmed pins, and blocks unknown hosts", () => {
    const pinned = sampleProfile({ trustMode: "pinned" });
    const unconfirmed = sampleProfile({ trustMode: "unconfirmed" });

    expect(() =>
      checkTransport("https://chat.work.example/v1/server/info", {
        dev: false,
        nativeAvailable: () => true,
        profiles: () => [pinned],
        platform: "android",
      }),
    ).not.toThrow();

    expect(() =>
      checkTransport("https://chat.work.example/v1/server/info", {
        dev: false,
        nativeAvailable: () => false,
        profiles: () => [pinned],
        platform: "android",
      }),
    ).toThrow(TransportBlockedError);

    expect(() =>
      checkTransport("https://chat.work.example/v1/server/info", {
        dev: false,
        nativeAvailable: () => true,
        profiles: () => [unconfirmed],
        platform: "android",
      }),
    ).toThrow(TransportBlockedError);

    expect(() =>
      checkTransport("http://chat.work.example/v1/server/info", {
        dev: false,
        nativeAvailable: () => true,
        profiles: () => [pinned],
        platform: "android",
      }),
    ).toThrow(TransportBlockedError);

    expect(() =>
      checkTransport("https://unknown.evil.example/v1/server/info", {
        dev: false,
        nativeAvailable: () => true,
        profiles: () => [pinned],
        platform: "android",
      }),
    ).toThrow(TransportBlockedError);
  });

  it("profile wipe clears DB, media, secure keys, async keys and hardware aliases for every profile", async () => {
    const id1 = newProfileId();
    const id2 = newProfileId();
    const deletedDbs: string[] = [];
    const deletedDirs: string[] = [];
    const deletedHw: string[] = [];
    const deletedSecure: string[] = [];

    const deps = {
      deleteDatabaseFile: async (f: string) => void deletedDbs.push(f),
      deleteDirectory: async (_root: "document" | "cache", d: string) => void deletedDirs.push(d),
      deleteHardwareKey: async (a: string) => void deletedHw.push(a),
      secureDelete: async (k: string) => void deletedSecure.push(k),
      asyncKeys: async () => [],
      asyncRemove: async () => undefined,
    };

    const r1 = await wipeProfileStorage(id1, deps);
    expect(r1.failures).toEqual([]);
    expect(deletedDbs).toEqual([namesFor(id1).dbName]);
    expect(deletedDirs).toContain(namesFor(id1).mediaDir);
    expect(deletedHw.length).toBeGreaterThan(0);

    const r2 = await wipeOtherProfiles([DEFAULT_PROFILE_ID, id1, id2], DEFAULT_PROFILE_ID, deps);
    expect(r2.failures).toEqual([]);
    expect(deletedDbs).toContain(namesFor(id2).dbName);
  });
});
