/**
 * Phase 3 round 4 — which server profile / server id this database belongs to (migration 025).
 */
import type { IDatabase } from "./database-types";

export type ProfileMetaRow = { profileId: string; serverId: string | null; boundAt: number };

export type BindingCheck =
  | { ok: true; boundNow: boolean }
  | { ok: false; code: "SERVER_CHANGED" | "PROFILE_MISMATCH"; expected: string; got: string };

export class ProfileMetaStore {
  constructor(private readonly db: IDatabase) {}

  async get(): Promise<ProfileMetaRow | null> {
    const r = await this.db.getFirst<{ profile_id: string; server_id: string | null; bound_at: number }>(
      "SELECT profile_id, server_id, bound_at FROM profile_meta WHERE id = 1",
    );
    return r ? { profileId: r.profile_id, serverId: r.server_id, boundAt: r.bound_at } : null;
  }

  /**
   * Check (and on first use record) the binding. A database made for another profile, or for
   * another server id, is refused — the caller blocks the app with a clear message.
   */
  async checkAndBind(profileId: string, serverId: string | null, now: number): Promise<BindingCheck> {
    const cur = await this.get();
    if (!cur) {
      await this.db.run("INSERT OR IGNORE INTO profile_meta (id, profile_id, server_id, bound_at) VALUES (1, ?, ?, ?)", [profileId, serverId, now]);
      return { ok: true, boundNow: true };
    }
    if (cur.profileId !== profileId) return { ok: false, code: "PROFILE_MISMATCH", expected: cur.profileId, got: profileId };
    if (serverId == null) return { ok: true, boundNow: false };
    if (cur.serverId == null) {
      await this.db.run("UPDATE profile_meta SET server_id = ?, bound_at = ? WHERE id = 1 AND server_id IS NULL", [serverId, now]);
      return { ok: true, boundNow: true };
    }
    if (cur.serverId !== serverId) return { ok: false, code: "SERVER_CHANGED", expected: cur.serverId, got: serverId };
    return { ok: true, boundNow: false };
  }
}
