/**
 * Round 4: the profile this run of the app uses. Resolved once, synchronously, when first asked
 * (before services are built). Switching profiles writes the registry and restarts the JS runtime
 * (lib/servers/profile-switch), so a running app never mixes two profiles.
 */
import { readBuildDefaults, type BuildServerDefaults } from "./build-defaults";
import { namesFor, type ProfileNames } from "./profile-namespace";
import { ProfileRegistry } from "./profile-registry";
import { DEFAULT_PROFILE_ID, type ServerProfile } from "./profile-types";
import { expoSecureKv } from "./secure-kv";

let build: BuildServerDefaults | null = null;
let registry: ProfileRegistry | null = null;
let active: ServerProfile | null = null;

export function buildDefaults(): BuildServerDefaults {
  if (!build) build = readBuildDefaults();
  return build;
}

export function profileRegistry(): ProfileRegistry {
  if (!registry) registry = new ProfileRegistry(expoSecureKv, buildDefaults);
  return registry;
}

export function activeProfile(): ServerProfile {
  if (!active) {
    const r = profileRegistry();
    active = r.resolveActive(r.readSync());
  }
  return active;
}

export function activeProfileId(): string {
  return activeProfile().id;
}

export function activeNames(): ProfileNames {
  return namesFor(activeProfileId());
}

export function isDefaultProfileActive(): boolean {
  return activeProfileId() === DEFAULT_PROFILE_ID;
}

/** Refresh the in-memory copy after the registry changed for the active profile (same id only). */
export function refreshActiveProfile(next: ServerProfile): void {
  if (active && next.id === active.id) active = next;
}

/** Tests only. */
export function __setActiveProfileForTests(p: ServerProfile | null, r?: ProfileRegistry | null): void {
  active = p;
  if (r !== undefined) registry = r;
  build = null;
}
