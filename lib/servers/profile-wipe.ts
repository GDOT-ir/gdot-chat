/**
 * Round 4: deleting one profile's storage (remove server / sign out with other profiles left) and
 * every profile's storage (duress PIN, too many wrong PINs).
 *
 * The default profile uses the old names; its AsyncStorage prefixes are shared with the
 * namespaced ones ("gdot.sk.share." vs "gdot.sk.share.p.<id>."), so a default wipe skips keys that
 * belong to another profile.
 */
import { ACCOUNT_ASYNC_PREFIXES, ACCOUNT_SECURE_KEYS, namesFor } from "./profile-namespace";
import { DEFAULT_PROFILE_ID } from "./profile-types";

export type ProfileWipeDeps = {
  deleteDatabaseFile(name: string): Promise<void>;
  deleteHardwareKey(alias: string): Promise<void>;
  deleteDirectory(root: "document" | "cache", name: string): Promise<void>;
  secureDelete(key: string): Promise<void>;
  asyncKeys(): Promise<readonly string[]>;
  asyncRemove(keys: string[]): Promise<void>;
};

const OTHER_PROFILE_SUFFIX = /^p\.[0-9a-f]{32}\./;

export async function wipeProfileStorage(profileId: string, d: ProfileWipeDeps): Promise<{ failures: string[] }> {
  const n = namesFor(profileId);
  const failures: string[] = [];
  const step = async (name: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (e) {
      failures.push(name + ": " + (e instanceof Error ? e.message : String(e)));
    }
  };
  await step("database", () => d.deleteDatabaseFile(n.dbName));
  await step("dsk", () => d.deleteHardwareKey(n.dskAlias));
  await step("idwrap", () => d.deleteHardwareKey(n.idWrapAlias));
  await step("media", () => d.deleteDirectory("document", n.mediaDir));
  await step("media-tmp", () => d.deleteDirectory("cache", n.mediaTmpDir));
  for (const k of ACCOUNT_SECURE_KEYS) await step("secure " + k, () => d.secureDelete(n.secureKey(k)));
  await step("async", async () => {
    const keys = await d.asyncKeys();
    const exact = new Set(ACCOUNT_SECURE_KEYS.map((k) => n.secureKey(k)));
    const legacySealedPrefix = "gdot_sealed_v1_" + profileId + "_";
    const mine = keys.filter((k) =>
      exact.has(k) ||
      k.startsWith(legacySealedPrefix) ||
      (profileId === DEFAULT_PROFILE_ID && k === "gdot_push_mode_v1") ||
      ACCOUNT_ASYNC_PREFIXES.some((base) => {
        const prefix = n.asyncPrefix(base);
        if (!k.startsWith(prefix)) return false;
        return profileId !== DEFAULT_PROFILE_ID || !OTHER_PROFILE_SUFFIX.test(k.slice(prefix.length));
      }),
    );
    if (mine.length) await d.asyncRemove(mine);
  });
  return { failures };
}

/** Every profile except `exceptId` (the active one is wiped by the destructive sign-out itself). */
export async function wipeOtherProfiles(knownIds: readonly string[], exceptId: string, d: ProfileWipeDeps): Promise<{ failures: string[] }> {
  const failures: string[] = [];
  for (const id of [...new Set(knownIds)]) {
    if (id === exceptId) continue;
    const r = await wipeProfileStorage(id, d);
    failures.push(...r.failures.map((f) => id + "/" + f));
  }
  return { failures };
}
