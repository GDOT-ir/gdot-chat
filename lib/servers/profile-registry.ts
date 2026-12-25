/**
 * Round 4: the list of server profiles and which one is active, in the keychain (SecureKv).
 *
 * Read synchronously once at start-up (lib/servers/active-profile) so every service is built for
 * the active profile; written asynchronously (serialized) by the profile screens. A damaged entry
 * reads as "no registry", which falls back to the default profile without touching any data.
 */
import { buildDefaultProfile, type BuildServerDefaults } from "./build-defaults";
import {
  DEFAULT_PROFILE_ID,
  isValidProfileId,
  MAX_PINS,
  MAX_PROFILES,
  ProfileError,
  type ProfileRegistryState,
  type ServerProfile,
  type SpkiPin,
} from "./profile-types";
import type { SecureKv } from "./secure-kv";

export const REGISTRY_KEY = "gdot.profiles.v1";

const isStr = (v: unknown): v is string => typeof v === "string";
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const PIN_SOURCES = ["build", "qr", "user", "confirmed", "rotation"];

function validPin(p: unknown): p is SpkiPin {
  const o = p as Partial<SpkiPin> | null;
  return (
    !!o &&
    isStr(o.sha256) &&
    /^[A-Za-z0-9+/]{43}=$/.test(o.sha256) &&
    isStr(o.label) &&
    isStr(o.source) &&
    PIN_SOURCES.includes(o.source) &&
    isNum(o.addedAt) &&
    (o.removeAfter == null || isNum(o.removeAfter))
  );
}

function validProfile(p: unknown): p is ServerProfile {
  const o = p as Partial<ServerProfile> | null;
  return (
    !!o &&
    isValidProfileId(o.id) &&
    isStr(o.displayName) &&
    isStr(o.baseUrl) &&
    (o.serverId === null || isStr(o.serverId)) &&
    Array.isArray(o.pins) &&
    o.pins.length <= MAX_PINS &&
    o.pins.every(validPin) &&
    Array.isArray(o.backupPins) &&
    o.backupPins.length <= MAX_PINS &&
    o.backupPins.every(validPin) &&
    (o.pinMode === "anchor" || o.pinMode === "leaf") &&
    (o.trustMode === "pinned" || o.trustMode === "unconfirmed" || o.trustMode === "system" || o.trustMode === "dev-http") &&
    isNum(o.rotationSeq) &&
    (o.ktPublicKey === null || isStr(o.ktPublicKey)) &&
    isStr(o.loginOrigin) &&
    (o.minClientVersion === null || isStr(o.minClientVersion)) &&
    (o.privacyPolicyUrl == null || isStr(o.privacyPolicyUrl)) &&
    (o.termsUrl == null || isStr(o.termsUrl)) &&
    (o.operatorContact == null || isStr(o.operatorContact)) &&
    isNum(o.createdAt) &&
    isNum(o.lastUsedAt) &&
    typeof o.accountCreated === "boolean"
  );
}

export function parseRegistry(raw: string | null): ProfileRegistryState | null {
  if (!raw) return null;
  try {
    const o = JSON.parse(raw) as Partial<ProfileRegistryState>;
    if (!o || o.v !== 1 || !isValidProfileId(o.activeId) || !Array.isArray(o.profiles) || !Array.isArray(o.knownIds)) return null;
    if (o.profiles.length > MAX_PROFILES || !o.profiles.every(validProfile)) return null;
    if (!o.knownIds.every(isValidProfileId)) return null;
    const ids = o.profiles.map((p) => p.id);
    if (new Set(ids).size !== ids.length) return null;
    return { v: 1, activeId: o.activeId, profiles: o.profiles, knownIds: [...new Set([...o.knownIds, ...ids])] };
  } catch {
    return null;
  }
}

export class ProfileRegistry {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly kv: SecureKv,
    private readonly build: () => BuildServerDefaults,
    private readonly now: () => number = Date.now,
  ) {}

  readSync(): ProfileRegistryState | null {
    return parseRegistry(this.kv.getItem(REGISTRY_KEY));
  }

  async read(): Promise<ProfileRegistryState | null> {
    return parseRegistry(await this.kv.getItemAsync(REGISTRY_KEY));
  }

  /** The profile the app runs with: the registry's active one, or the default (build) profile. */
  resolveActive(state: ProfileRegistryState | null): ServerProfile {
    const b = this.build();
    if (state) {
      const p = state.profiles.find((x) => x.id === state.activeId);
      if (p) return p.id === DEFAULT_PROFILE_ID ? buildDefaultProfile(b, this.now(), p) : p;
      if (state.profiles.length === 0) return buildDefaultProfile(b, this.now(), null);
    }
    return buildDefaultProfile(b, this.now(), state?.profiles.find((x) => x.id === DEFAULT_PROFILE_ID) ?? null);
  }

  /** Every profile as the app sees it (the default one merged with the build values). */
  list(state: ProfileRegistryState | null): ServerProfile[] {
    const b = this.build();
    if (!state) return [buildDefaultProfile(b, this.now(), null)];
    return state.profiles.map((p) => (p.id === DEFAULT_PROFILE_ID ? buildDefaultProfile(b, this.now(), p) : p));
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  private async writeRaw(s: ProfileRegistryState): Promise<void> {
    await this.kv.setItemAsync(REGISTRY_KEY, JSON.stringify(s));
  }

  /**
   * Upgrade / first start: create the registry with the default profile. Existing installs keep
   * every file, key and alias under its old name (the default profile uses the old names), so
   * nothing secret is moved. Safe to run again.
   */
  ensure(): Promise<ProfileRegistryState> {
    return this.serial(async () => {
      const cur = await this.read();
      if (cur) return cur;
      const def = buildDefaultProfile(this.build(), this.now(), null);
      const s: ProfileRegistryState = { v: 1, activeId: DEFAULT_PROFILE_ID, profiles: [def], knownIds: [DEFAULT_PROFILE_ID] };
      await this.writeRaw(s);
      return s;
    });
  }

  /** Apply a change to the stored state (creates it first if needed). */
  update(fn: (s: ProfileRegistryState) => ProfileRegistryState): Promise<ProfileRegistryState> {
    return this.serial(async () => {
      const cur = (await this.read()) ?? {
        v: 1 as const,
        activeId: DEFAULT_PROFILE_ID,
        profiles: [buildDefaultProfile(this.build(), this.now(), null)],
        knownIds: [DEFAULT_PROFILE_ID],
      };
      const next = fn(JSON.parse(JSON.stringify(cur)) as ProfileRegistryState);
      const checked = parseRegistry(JSON.stringify(next));
      if (!checked) throw new ProfileError("BAD_URL", "The server list could not be saved (invalid data).");
      await this.writeRaw(checked);
      return checked;
    });
  }

  upsert(p: ServerProfile): Promise<ProfileRegistryState> {
    return this.update((s) => {
      const i = s.profiles.findIndex((x) => x.id === p.id);
      if (i < 0) {
        if (s.profiles.length >= MAX_PROFILES) throw new ProfileError("TOO_MANY", "At most " + MAX_PROFILES + " servers.");
        if (s.profiles.some((x) => x.baseUrl === p.baseUrl)) throw new ProfileError("DUPLICATE", "This server is already in the list.");
        s.profiles.push(p);
      } else s.profiles[i] = p;
      if (!s.knownIds.includes(p.id)) s.knownIds.push(p.id);
      return s;
    });
  }

  patch(id: string, fn: (p: ServerProfile) => ServerProfile): Promise<ProfileRegistryState> {
    return this.update((s) => {
      const i = s.profiles.findIndex((x) => x.id === id);
      if (i < 0) {
        if (id !== DEFAULT_PROFILE_ID) throw new ProfileError("NOT_FOUND", "This server is not in the list.");
        s.profiles.push(fn(buildDefaultProfile(this.build(), this.now(), null)));
      } else s.profiles[i] = fn(s.profiles[i]!);
      return s;
    });
  }

  setActive(id: string): Promise<ProfileRegistryState> {
    return this.update((s) => {
      const p = s.profiles.find((x) => x.id === id);
      if (!p) throw new ProfileError("NOT_FOUND", "This server is not in the list.");
      p.lastUsedAt = this.now();
      s.activeId = id;
      return s;
    });
  }

  /** Drop a profile from the list (its data is wiped separately, first). knownIds keeps it until forgotten. */
  remove(id: string): Promise<ProfileRegistryState> {
    return this.update((s) => {
      s.profiles = s.profiles.filter((x) => x.id !== id);
      if (s.activeId === id) {
        const next = [...s.profiles].sort((a, b) => b.lastUsedAt - a.lastUsedAt)[0];
        s.activeId = next?.id ?? DEFAULT_PROFILE_ID;
      }
      return s;
    });
  }

  /** After a profile's storage is gone for good. */
  forget(id: string): Promise<ProfileRegistryState> {
    return this.update((s) => {
      s.knownIds = s.knownIds.filter((x) => x !== id || s.profiles.some((p) => p.id === x));
      return s;
    });
  }

  /** Wipe-everything: the next start behaves like a fresh install (default server pre-filled). */
  clear(): Promise<void> {
    return this.serial(() => this.kv.deleteItemAsync(REGISTRY_KEY));
  }
}
