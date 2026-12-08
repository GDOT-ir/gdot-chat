/** Step 9 additions to IdentityAlertStore: per-user unseen / acknowledge, hydrate, listeners. */
import { describe, expect, it } from "vitest";

import { IdentityAlertStore, MemoryIdentityAlertPersistence } from "@/lib/identity/identity-alerts";

describe("IdentityAlertStore (step 9)", () => {
  it("unseenFor / markSeenFor work per user and per kind; listeners get null on changes", async () => {
    const s = new IdentityAlertStore(() => 5);
    const u = crypto.randomUUID();
    const v = crypto.randomUUID();
    const events: (string | null)[] = [];
    s.subscribe((a) => events.push(a ? a.kind : null));
    s.raise({ kind: "contact_device_added", key: `${u}:1`, userId: u, detail: "" });
    s.raise({ kind: "contact_mik_changed", key: `${u}:m`, userId: u, detail: "" });
    s.raise({ kind: "contact_device_removed", key: `${v}:1`, userId: v, detail: "" });
    expect(s.unseenFor(u).map((a) => a.kind)).toEqual(["contact_mik_changed", "contact_device_added"]);
    expect(s.markSeenFor(u, ["contact_device_added"])).toBe(1);
    expect(s.unseenFor(u).map((a) => a.kind)).toEqual(["contact_mik_changed"]);
    expect(s.markSeenFor(u)).toBe(1);
    expect(s.markSeenFor(u)).toBe(0);
    expect(s.unseenFor(v)).toHaveLength(1);
    expect(s.forUser(u)).toHaveLength(2);
    expect(events).toEqual(["contact_device_added", "contact_mik_changed", "contact_device_removed", null, null]);
    expect(s.list("contact_mik_changed")[0]).toMatchObject({ severity: "critical", title: "identity changed", seenAt: 5 });
  });

  it("hydrate keeps alerts raised before it and merges persisted ones without duplicates", async () => {
    const p = new MemoryIdentityAlertPersistence();
    const first = new IdentityAlertStore(() => 1, p);
    first.raise({ kind: "kt_fork", key: "a", detail: "" });
    first.raise({ kind: "kt_fork", key: "b", detail: "" });
    await first.flush();
    const second = new IdentityAlertStore(() => 2, p);
    second.raise({ kind: "kt_fork", key: "b", detail: "early" });
    second.raise({ kind: "kt_fork", key: "c", detail: "" });
    await second.hydrate();
    await second.hydrate();
    expect(second.list().map((a) => a.key).sort()).toEqual(["a", "b", "c"]);
  });
});
