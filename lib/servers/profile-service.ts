/**
 * Round 4: adding, checking, switching and removing server profiles; keeping the active profile's
 * pins current (signed rotations) and binding it to its server's id.
 *
 * Pure logic with injected effects, so it runs the same in unit tests and in the app.
 */
import type { NativeProbeResult } from "gdot-tls-pinning";

import { witnessListsEqual } from "@/lib/identity/kt-witness-verifier";
import { applyRotations } from "./pin-rotation";
import type { TrustBlock } from "./pin-status";
import type { ProfileRegistry } from "./profile-registry";
import {
  checkUrlAllowed,
  cleanDisplayName,
  DEFAULT_PROFILE_ID,
  hostPortOf,
  newProfileId,
  normalizeBaseUrl,
  parsePin,
  parsePinList,
  ProfileError,
  type KtWitnessConfig,
  type PinMode,
  type ServerProfile,
  type SpkiPin,
} from "./profile-types";
import { compareVersions, type ServerInfo } from "./server-info";
import { parseServerQr } from "./server-qr";

export type ServerDraft = {
  baseUrl: string;
  name: string | null;
  pins: string[];
  backupPins: string[];
  pinMode: PinMode;
  ktPublicKey: string | null;
  senderCertPublicKey?: string | null;
  libSignalTrustRootPublicKey?: string | null;
  ktWitnesses?: KtWitnessConfig[];
  ktWitnessQuorum?: number;
  loginOrigin: string | null;
  serverId: string | null;
  source: "qr" | "user" | "confirmed";
};

export type CheckedDraft = { draft: ServerDraft; info: ServerInfo; profile: ServerProfile; needsUpdate: boolean };

export type RefreshResult =
  | { ok: true; boundNow: boolean; rotationsApplied: number[]; rotationsRejected: { seq: number | null; reason: string }[]; ktChanged: boolean; witnessesChanged: boolean; advertisedWitnesses?: { witnesses: KtWitnessConfig[]; quorum: number }; needsUpdate: boolean }
  | { ok: false; block: TrustBlock };

export type ProfileServiceDeps = {
  registry: ProfileRegistry;
  now: () => number;
  dev: boolean;
  clientVersion: string;
  /** GET /v1/server/info through the normal (guarded, pinned) transport. */
  fetchInfo: (baseUrl: string) => Promise<ServerInfo>;
  probe: (baseUrl: string) => Promise<NativeProbeResult>;
  registerCandidate: (p: ServerProfile) => void;
  clearCandidate: (id: string) => void;
  syncPins: () => void;
  active: () => ServerProfile;
  setActiveInMemory: (p: ServerProfile) => void;
  reportBlock: (b: TrustBlock) => void;
  wipeProfile: (id: string) => Promise<{ failures: string[] }>;
  restart: () => boolean;
};

const pinOf = (sha256: string, label: string, source: SpkiPin["source"], now: number): SpkiPin => ({ sha256, label, source, addedAt: now, removeAfter: null });

function hostLabel(baseUrl: string): string {
  try {
    return hostPortOf(baseUrl).host;
  } catch {
    return "Server";
  }
}

export class ProfileService {
  constructor(private readonly d: ProfileServiceDeps) {}

  async list(): Promise<{ profiles: ServerProfile[]; activeId: string }> {
    const s = await this.d.registry.ensure();
    return { profiles: this.d.registry.list(s), activeId: this.d.active().id };
  }

  draftFromQr(text: string): ServerDraft {
    const q = parseServerQr(text);
    checkUrlAllowed(q.baseUrl, { dev: this.d.dev });
    return { ...q, source: "qr" };
  }

  draftFromManual(input: { url: string; name?: string; pins?: string; backupPins?: string; leaf?: boolean }): ServerDraft {
    const baseUrl = normalizeBaseUrl(input.url);
    checkUrlAllowed(baseUrl, { dev: this.d.dev });
    const pins = input.pins?.trim() ? parsePinList(input.pins) : [];
    const backupPins = (input.backupPins?.trim() ? parsePinList(input.backupPins) : []).filter((p) => !pins.includes(p));
    if (pins.length === 0 && backupPins.length > 0) throw new ProfileError("NO_PINS", "Enter the main pin, not only a backup pin.");
    return {
      baseUrl,
      name: input.name?.trim() ? input.name : null,
      pins,
      backupPins,
      pinMode: input.leaf ? "leaf" : "anchor",
      ktPublicKey: null,
      loginOrigin: null,
      serverId: null,
      source: "user",
    };
  }

  /**
   * No pin was given for an https server: read its chain (without trusting it) so the user can
   * compare the fingerprint with the one the server's admin published.
   */
  async probeDraft(draft: ServerDraft): Promise<NativeProbeResult> {
    if (!draft.baseUrl.startsWith("https://")) throw new ProfileError("BAD_URL", "Only https servers have a certificate to confirm.");
    return this.d.probe(draft.baseUrl);
  }

  /** The user confirmed the fingerprint the probe showed (the pin is the chosen certificate's). */
  withConfirmedPin(draft: ServerDraft, pin: string, mode: PinMode): ServerDraft {
    return { ...draft, pins: [parsePin(pin)], pinMode: mode, source: "confirmed" };
  }

  private candidateOf(draft: ServerDraft, id: string): ServerProfile {
    const now = this.d.now();
    const isHttp = draft.baseUrl.startsWith("http://");
    if (!isHttp && draft.pins.length === 0 && !this.d.dev) {
      throw new ProfileError("NO_PINS", "Scan the server's code, enter its pin, or confirm its fingerprint first.");
    }
    const src: SpkiPin["source"] = draft.source === "qr" ? "qr" : draft.source === "confirmed" ? "confirmed" : "user";
    return {
      id,
      displayName: cleanDisplayName(draft.name ?? "", hostLabel(draft.baseUrl)),
      baseUrl: draft.baseUrl,
      serverId: draft.serverId,
      pins: draft.pins.map((p, i) => pinOf(p, "Pin " + (i + 1), src, now)),
      backupPins: draft.backupPins.map((p, i) => pinOf(p, "Backup pin " + (i + 1), src, now)),
      pinMode: draft.pinMode,
      trustMode: isHttp ? "dev-http" : draft.pins.length ? "pinned" : "system",
      rotationSeq: 0,
      ktPublicKey: draft.ktPublicKey,
      loginOrigin: draft.loginOrigin ?? "gdot-chat",
      minClientVersion: null,
      createdAt: now,
      lastUsedAt: 0,
      accountCreated: false,
    };
  }

  /** Talk to the server once, with its pins enforced, before it is saved. */
  async checkDraft(draft: ServerDraft): Promise<CheckedDraft> {
    const { profiles } = await this.list();
    if (profiles.some((p) => p.baseUrl === draft.baseUrl)) throw new ProfileError("DUPLICATE", "This server is already in the list.");
    const id = newProfileId();
    let cand = this.candidateOf(draft, id);
    this.d.registerCandidate(cand);
    let info: ServerInfo;
    try {
      info = await this.d.fetchInfo(draft.baseUrl);
    } finally {
      this.d.clearCandidate(id);
    }
    if (draft.serverId && draft.serverId.toLowerCase() !== info.serverId) {
      throw new ProfileError("BAD_QR", "The server's id does not match the code you scanned. Do not use this server.");
    }
    if (profiles.some((p) => p.serverId === info.serverId)) throw new ProfileError("DUPLICATE", "This server is already in the list (under another address).");
    if (draft.ktPublicKey && info.ktPublicKey && draft.ktPublicKey !== info.ktPublicKey) {
      throw new ProfileError("BAD_QR", "The server's key-transparency key does not match the code you scanned. Do not use this server.");
    }
    cand = {
      ...cand,
      serverId: info.serverId,
      displayName: draft.name ? cand.displayName : cleanDisplayName(info.name, cand.displayName),
      // Accepted once, now; later changes are ignored (see refreshActive).
      ktPublicKey: draft.ktPublicKey ?? info.ktPublicKey,
      senderCertPublicKey: draft.senderCertPublicKey ?? info.senderCertPublicKey ?? null,
      libSignalTrustRootPublicKey: draft.libSignalTrustRootPublicKey ?? info.libSignalTrustRootPublicKey ?? null,
      ktWitnesses: draft.ktWitnesses && draft.ktWitnesses.length > 0 ? draft.ktWitnesses : (info.ktWitnesses ?? []),
      ktWitnessQuorum: draft.ktWitnesses && draft.ktWitnesses.length > 0 ? (draft.ktWitnessQuorum ?? draft.ktWitnesses.length) : (info.ktWitnessQuorum ?? 0),
      loginOrigin: draft.loginOrigin ?? info.loginOrigin,
      minClientVersion: info.minClientVersion,
      privacyPolicyUrl: info.privacyPolicyUrl ?? null,
      termsUrl: info.termsUrl ?? null,
      operatorContact: info.operatorContact ?? null,
    };
    if (cand.trustMode === "pinned") cand = applyRotations(cand, info.pinRotations, this.d.now()).profile;
    const needsUpdate = info.minClientVersion != null && compareVersions(this.d.clientVersion, info.minClientVersion) < 0;
    return { draft, info, profile: cand, needsUpdate };
  }

  async saveChecked(c: CheckedDraft, opts: { switchNow: boolean }): Promise<{ profile: ServerProfile; restarted: boolean }> {
    await this.d.registry.upsert(c.profile);
    this.d.syncPins();
    if (!opts.switchNow) return { profile: c.profile, restarted: false };
    return { profile: c.profile, restarted: await this.switchTo(c.profile.id) };
  }

  /**
   * After unlock / on foreground: bind the active profile to its server id, apply signed pin
   * rotations, record the minimum app version. A different server id blocks the profile.
   */
  async refreshActive(): Promise<RefreshResult> {
    const p = this.d.active();
    if (!p.baseUrl) return { ok: false, block: { code: "HTTPS_REQUIRED" } };
    const info = await this.d.fetchInfo(p.baseUrl);
    if (p.serverId && p.serverId !== info.serverId) {
      const block: TrustBlock = { code: "SERVER_CHANGED", expected: p.serverId, got: info.serverId };
      this.d.reportBlock(block);
      return { ok: false, block };
    }
    const now = this.d.now();
    let next: ServerProfile = {
      ...p,
      serverId: info.serverId,
      minClientVersion: info.minClientVersion,
      privacyPolicyUrl: info.privacyPolicyUrl ?? null,
      termsUrl: info.termsUrl ?? null,
      operatorContact: info.operatorContact ?? null,
    };
    let applied: number[] = [];
    let rejected: { seq: number | null; reason: string }[] = [];
    if (p.trustMode === "pinned") {
      const r = applyRotations(next, info.pinRotations, now);
      next = r.profile;
      applied = r.applied;
      rejected = r.rejected;
    }
    // The key-transparency key is fixed when the profile is added (default: the build's key).
    const ktChanged = p.id !== DEFAULT_PROFILE_ID && p.ktPublicKey != null && info.ktPublicKey != null && info.ktPublicKey !== p.ktPublicKey;
    const changed = JSON.stringify(next) !== JSON.stringify(p);
    if (changed) {
      const saved = next;
      await this.d.registry.patch(p.id, (stored) => ({
        ...stored,
        serverId: saved.serverId,
        minClientVersion: saved.minClientVersion,
        privacyPolicyUrl: saved.privacyPolicyUrl ?? null,
        termsUrl: saved.termsUrl ?? null,
        operatorContact: saved.operatorContact ?? null,
        pins: p.id === DEFAULT_PROFILE_ID ? saved.pins.filter((x) => x.source !== "build") : saved.pins,
        backupPins: p.id === DEFAULT_PROFILE_ID ? saved.backupPins.filter((x) => x.source !== "build") : saved.backupPins,
        rotationSeq: saved.rotationSeq,
      }));
      this.d.setActiveInMemory(next);
      if (applied.length) this.d.syncPins();
    }
    const advertisedList = info.ktWitnesses ?? [];
    const advertisedQuorum = info.ktWitnessQuorum ?? 0;
    const pinnedList = p.ktWitnesses ?? [];
    const pinnedQuorum = p.ktWitnessQuorum ?? 0;
    const witnessesChanged = !witnessListsEqual(pinnedList, advertisedList) || pinnedQuorum !== advertisedQuorum;
    const needsUpdate = info.minClientVersion != null && compareVersions(this.d.clientVersion, info.minClientVersion) < 0;
    return {
      ok: true,
      boundNow: !p.serverId,
      rotationsApplied: applied,
      rotationsRejected: rejected,
      ktChanged,
      witnessesChanged,
      advertisedWitnesses: witnessesChanged ? { witnesses: advertisedList, quorum: advertisedQuorum } : undefined,
      needsUpdate,
    };
  }

  /**
   * Decision 6: an install whose server has no pin yet confirms the fingerprint once. The pin is
   * the certificate the user picked from the probed chain.
   */
  async confirmActivePin(pin: string, mode: PinMode): Promise<ServerProfile> {
    const p = this.d.active();
    if (p.trustMode !== "unconfirmed" && p.trustMode !== "system") throw new ProfileError("BAD_PIN", "This server is already pinned.");
    const sha = parsePin(pin);
    const now = this.d.now();
    const next: ServerProfile = { ...p, pins: [pinOf(sha, "Confirmed pin", "confirmed", now)], pinMode: mode, trustMode: "pinned" };
    await this.d.registry.patch(p.id, (s) => ({ ...s, pins: next.pins, pinMode: mode, trustMode: "pinned" }));
    this.d.setActiveInMemory(next);
    this.d.syncPins();
    return next;
  }

  /**
   * Decision 8: after a pin mismatch the new pin must be typed or scanned (never one tap on what
   * the server shows). When the failed chain is known, the typed pin must be one of its keys.
   */
  async acceptNewPin(profileId: string, typed: string, seenPins: readonly string[]): Promise<ServerProfile> {
    const sha = parsePin(typed);
    if (seenPins.length > 0 && !seenPins.includes(sha)) {
      throw new ProfileError("BAD_PIN", "This pin is not one of the server's certificates. Check it with the server's admin.");
    }
    const now = this.d.now();
    const s = await this.d.registry.patch(profileId, (p) => ({
      ...p,
      pins: [pinOf(sha, "Replaced pin", "user", now)],
      trustMode: p.baseUrl.startsWith("https://") ? "pinned" : p.trustMode,
    }));
    const next = this.d.registry.list(s).find((p) => p.id === profileId)!;
    if (profileId === this.d.active().id) this.d.setActiveInMemory(next);
    this.d.syncPins();
    return next;
  }

  /** Round 6 Part 6b: explicitly confirm a server's witness list & quorum (or M = 0 intranet mode). */
  async acceptWitnessPolicy(
    profileId: string,
    witnesses: KtWitnessConfig[],
    quorum: number,
  ): Promise<ServerProfile> {
    const clean = witnesses
      .filter((w) => w.id.trim().length > 0 && w.publicKey.trim().length > 0)
      .map((w) => ({ id: w.id.trim(), publicKey: w.publicKey.trim() }));
    const clampedQuorum = Math.max(0, Math.min(Math.floor(quorum), clean.length));
    const s = await this.d.registry.patch(profileId, (p) => ({
      ...p,
      ktWitnesses: clean,
      ktWitnessQuorum: clampedQuorum,
    }));
    const next = this.d.registry.list(s).find((p) => p.id === profileId)!;
    if (profileId === this.d.active().id) this.d.setActiveInMemory(next);
    return next;
  }

  /** Decision 7: leaf pinning (public-CA servers) — the pin must then be renewed with every certificate. */
  async setPinMode(profileId: string, mode: PinMode): Promise<void> {
    const s = await this.d.registry.patch(profileId, (p) => ({ ...p, pinMode: mode }));
    const next = this.d.registry.list(s).find((p) => p.id === profileId)!;
    if (profileId === this.d.active().id) this.d.setActiveInMemory(next);
    this.d.syncPins();
  }

  async rename(profileId: string, name: string): Promise<void> {
    const s = await this.d.registry.patch(profileId, (p) => ({ ...p, displayName: cleanDisplayName(name, p.displayName) }));
    const next = this.d.registry.list(s).find((p) => p.id === profileId)!;
    if (profileId === this.d.active().id) this.d.setActiveInMemory(next);
  }

  /** Remove another (not the active) profile and delete everything it stored on this phone. */
  async remove(profileId: string): Promise<{ failures: string[] }> {
    if (profileId === this.d.active().id) throw new ProfileError("NOT_FOUND", "Switch to another server before removing this one.");
    const { profiles } = await this.list();
    if (!profiles.some((p) => p.id === profileId)) throw new ProfileError("NOT_FOUND", "This server is not in the list.");
    await this.d.registry.remove(profileId);
    this.d.syncPins();
    const r = await this.d.wipeProfile(profileId);
    if (r.failures.length === 0) await this.d.registry.forget(profileId);
    return r;
  }

  /** Make another profile active; the app restarts (the user unlocks again with the same PIN). */
  async switchTo(profileId: string): Promise<boolean> {
    if (profileId === this.d.active().id) return false;
    await this.d.registry.setActive(profileId);
    return this.d.restart();
  }

  async markAccountCreated(): Promise<void> {
    const p = this.d.active();
    if (p.accountCreated) return;
    await this.d.registry.patch(p.id, (s) => ({ ...s, accountCreated: true }));
    this.d.setActiveInMemory({ ...p, accountCreated: true });
  }

  async markAccountGone(profileId: string): Promise<void> {
    try {
      await this.d.registry.patch(profileId, (s) => ({ ...s, accountCreated: false }));
    } catch {
      /* profile already removed */
    }
    const p = this.d.active();
    if (p.id === profileId) this.d.setActiveInMemory({ ...p, accountCreated: false });
  }

  /** Backups and QR codes are tagged with the server they belong to. */
  serverBinding(): { serverId: string | null; isDefault: boolean } {
    const p = this.d.active();
    return { serverId: p.serverId, isDefault: p.id === DEFAULT_PROFILE_ID };
  }
}
