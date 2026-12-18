/**
 * Phase 3 round 3 — the backup-only records (extension types 16–31 of the archive framing).
 * Binary values travel as base64. Decoders are strict: a record that does not have the expected
 * shape makes the whole backup "damaged" (the file is authenticated, so this only happens with a
 * bug or a hand-made file).
 */
import { base64ToBytes, bytesToBase64 } from "@/lib/crypto/encoding";
import type { ArchiveRecord } from "@/lib/history/history-archive";
import type { ContactTrust } from "@/lib/identity/contact-trust-store";
import type { StoredMembershipOp } from "@/lib/identity/group-membership";
import { IDENTITY_ALERT_TITLES, type IdentityAlert, type IdentityAlertKind, type IdentityAlertSeverity } from "@/lib/identity/identity-alerts";

import { BackupError } from "./backup-crypto";

export const BREC_META = 16;
export const BREC_TRUST = 17;
export const BREC_DEVLIST = 18;
export const BREC_MEMBERSHIP = 19;
export const BREC_ALERT = 20;
export const BREC_SETTINGS = 21;

/** Round 4: srv = the server id the account lives on (format 2; absent in older backups). */
export type BackupMeta = { acct: string; dev: string; at: number; app: string; srv?: string };
/** The settings a backup carries (never PIN, lock, duress or anything key-related). */
export type BackupSettings = {
  toggles: Record<string, boolean>;
  theme: string | null;
  media: { autoDownloadPolicy?: string; videoAutoplayInChat?: boolean; imageSendQuality?: string; videoRecordingQuality?: string };
};
export type BackupDeviceLists = { userId: string; lists: Uint8Array[] };
export type BackupMembership = { groupId: string; ops: StoredMembershipOp[] };

export type BackupRecord =
  | { t: "meta"; v: BackupMeta }
  | { t: "trust"; v: ContactTrust }
  | { t: "devlist"; v: BackupDeviceLists }
  | { t: "membership"; v: BackupMembership }
  | { t: "alert"; v: IdentityAlert }
  | { t: "settings"; v: BackupSettings };

const b64 = (b: Uint8Array) => bytesToBase64(b);
const b64n = (b: Uint8Array | null) => (b ? bytesToBase64(b) : null);

export function encodeBackupRecord(r: BackupRecord): ArchiveRecord {
  switch (r.t) {
    case "meta":
      return { k: "ext", t: BREC_META, v: { ...r.v } };
    case "trust": {
      const x = r.v;
      return {
        k: "ext",
        t: BREC_TRUST,
        v: { u: x.userId, mik: b64(x.mikPublic), at: x.pinnedAt, ack: x.ackVersion, cs: b64n(x.crossSig), csAt: x.crossSignedAt, strict: x.strict, to: b64n(x.mikChangedTo), lc: x.legacyChecked },
      };
    }
    case "devlist":
      return { k: "ext", t: BREC_DEVLIST, v: { u: r.v.userId, l: r.v.lists.map(b64) } };
    case "membership":
      return {
        k: "ext",
        t: BREC_MEMBERSHIP,
        v: { g: r.v.groupId, ops: r.v.ops.map((o) => ({ e: o.epoch, b: b64(o.body), s: b64(o.signature), su: o.signerUserId, sd: o.signerDeviceId })) },
      };
    case "alert":
      return { k: "ext", t: BREC_ALERT, v: { ...r.v } as unknown as Record<string, unknown> };
    case "settings":
      return { k: "ext", t: BREC_SETTINGS, v: { ...r.v } as unknown as Record<string, unknown> };
  }
}

const bad = (what: string): never => {
  throw new BackupError("CORRUPT", "The backup contains a damaged " + what + " record.");
};
const str = (x: unknown): x is string => typeof x === "string";
const num = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const bytes = (x: unknown, what: string): Uint8Array => {
  if (!str(x)) return bad(what);
  try {
    return base64ToBytes(x);
  } catch {
    return bad(what);
  }
};
const bytesN = (x: unknown, what: string): Uint8Array | null => (x === null || x === undefined ? null : bytes(x, what));

/** null: not a backup record (a history record) or an extension type this version does not know (skipped). */
export function decodeBackupRecord(r: ArchiveRecord): BackupRecord | null {
  if (r.k !== "ext") return null;
  const o = r.v;
  switch (r.t) {
    case BREC_META:
      if (!str(o.acct) || !str(o.dev) || !num(o.at) || !str(o.app) || (o.srv !== undefined && !str(o.srv))) bad("account");
      return {
        t: "meta",
        v: { acct: o.acct as string, dev: o.dev as string, at: o.at as number, app: o.app as string, ...(o.srv !== undefined ? { srv: o.srv as string } : {}) },
      };
    case BREC_TRUST: {
      if (!str(o.u) || !num(o.at) || !num(o.ack) || typeof o.strict !== "boolean" || (o.csAt !== null && o.csAt !== undefined && !num(o.csAt))) bad("contact trust");
      const mik = bytes(o.mik, "contact trust");
      if (mik.length !== 32) bad("contact trust");
      return {
        t: "trust",
        v: {
          userId: o.u as string,
          mikPublic: mik,
          pinnedAt: o.at as number,
          ackVersion: o.ack as number,
          crossSig: bytesN(o.cs, "contact trust"),
          crossSignedAt: (o.csAt as number | null | undefined) ?? null,
          strict: o.strict as boolean,
          mikChangedTo: bytesN(o.to, "contact trust"),
          legacyChecked: o.lc === true,
        },
      };
    }
    case BREC_DEVLIST:
      if (!str(o.u) || !Array.isArray(o.l) || o.l.length === 0) bad("device list");
      return { t: "devlist", v: { userId: o.u as string, lists: (o.l as unknown[]).map((x) => bytes(x, "device list")) } };
    case BREC_MEMBERSHIP: {
      if (!str(o.g) || !Array.isArray(o.ops)) bad("group membership");
      const ops = (o.ops as Record<string, unknown>[]).map((x) => {
        if (!x || !num(x.e) || !str(x.su) || !str(x.sd)) bad("group membership");
        return { epoch: x.e as number, body: bytes(x.b, "group membership"), signature: bytes(x.s, "group membership"), signerUserId: x.su as string, signerDeviceId: x.sd as string };
      });
      return { t: "membership", v: { groupId: o.g as string, ops } };
    }
    case BREC_ALERT: {
      if (!str(o.id) || !str(o.kind) || !str(o.key) || !str(o.detail) || !num(o.createdAt)) bad("security alert");
      if (!(o.kind as string in IDENTITY_ALERT_TITLES)) return null; // a kind this version does not know
      const sev = ["info", "warning", "critical"].includes(o.severity as string) ? (o.severity as IdentityAlertSeverity) : "info";
      const a: IdentityAlert = {
        id: o.id as string,
        kind: o.kind as IdentityAlertKind,
        title: IDENTITY_ALERT_TITLES[o.kind as IdentityAlertKind],
        key: o.key as string,
        detail: o.detail as string,
        createdAt: o.createdAt as number,
        severity: sev,
        seenAt: num(o.seenAt) ? o.seenAt : null,
      };
      if (str(o.userId)) a.userId = o.userId;
      if (num(o.version)) a.version = o.version;
      if (o.source && typeof o.source === "object" && !Array.isArray(o.source)) {
        const s = o.source as Record<string, unknown>;
        a.source = {
          ...(str(s.userId) ? { userId: s.userId } : {}),
          ...(str(s.deviceId) ? { deviceId: s.deviceId } : {}),
          ...(str(s.channel) ? { channel: s.channel } : {}),
        };
      }
      return { t: "alert", v: a };
    }
    case BREC_SETTINGS: {
      const toggles: Record<string, boolean> = {};
      if (o.toggles && typeof o.toggles === "object") {
        for (const [k, v] of Object.entries(o.toggles as Record<string, unknown>)) if (typeof v === "boolean") toggles[k] = v;
      }
      const m = (o.media && typeof o.media === "object" ? o.media : {}) as Record<string, unknown>;
      return {
        t: "settings",
        v: {
          toggles,
          theme: str(o.theme) ? o.theme : null,
          media: {
            ...(str(m.autoDownloadPolicy) ? { autoDownloadPolicy: m.autoDownloadPolicy } : {}),
            ...(typeof m.videoAutoplayInChat === "boolean" ? { videoAutoplayInChat: m.videoAutoplayInChat } : {}),
            ...(str(m.imageSendQuality) ? { imageSendQuality: m.imageSendQuality } : {}),
            ...(str(m.videoRecordingQuality) ? { videoRecordingQuality: m.videoRecordingQuality } : {}),
          },
        },
      };
    }
    default:
      return null;
  }
}
