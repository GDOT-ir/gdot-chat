import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { autoDownloadAllowed, AUTO_DOWNLOAD_LABELS } from "@/lib/media/auto-download-policy";

describe("auto-download policy", () => {
  it("defaults are labeled in plain language", () => {
    expect(AUTO_DOWNLOAD_LABELS.wifi).toBe("Wi-Fi only");
    expect(AUTO_DOWNLOAD_LABELS.always).toBe("Wi-Fi and mobile data");
    expect(AUTO_DOWNLOAD_LABELS.never).toBe("Never");
  });

  it("downloads on Wi-Fi only when the policy is Wi-Fi only", () => {
    expect(autoDownloadAllowed({ policy: "wifi", networkType: "WIFI", fromOwnDevice: false, accepted: true })).toBe(true);
    expect(autoDownloadAllowed({ policy: "wifi", networkType: "ETHERNET", fromOwnDevice: false, accepted: true })).toBe(true);
    expect(autoDownloadAllowed({ policy: "wifi", networkType: "CELLULAR", fromOwnDevice: false, accepted: true })).toBe(false);
    expect(autoDownloadAllowed({ policy: "wifi", networkType: null, fromOwnDevice: false, accepted: true })).toBe(false);
  });

  it("downloads on mobile data only when the policy allows Wi-Fi and mobile data", () => {
    expect(autoDownloadAllowed({ policy: "always", networkType: "CELLULAR", fromOwnDevice: false, accepted: true })).toBe(true);
    expect(autoDownloadAllowed({ policy: "never", networkType: "WIFI", fromOwnDevice: false, accepted: true })).toBe(false);
  });

  it("never auto-downloads from message requests or pending groups, whatever the setting", () => {
    for (const policy of ["wifi", "always", "never"] as const) {
      expect(autoDownloadAllowed({ policy, networkType: "WIFI", fromOwnDevice: false, accepted: false })).toBe(false);
    }
  });

  it("still fetches media this account sent from another own device", () => {
    expect(autoDownloadAllowed({ policy: "never", networkType: "CELLULAR", fromOwnDevice: true, accepted: false })).toBe(true);
  });
});

describe("auto-download enforcement points", () => {
  const root = path.resolve(__dirname, "../..");
  it("incoming media and resumed downloads both use the shared rule", () => {
    const dispatch = readFileSync(path.join(root, "lib/session/inbound/dispatch.ts"), "utf8");
    const resume = readFileSync(path.join(root, "lib/media/transfer/incoming-and-resume.ts"), "utf8");
    expect(dispatch).toContain("shouldAutoDownloadIncoming");
    expect(dispatch).toContain('group.inviteState !== "pending"');
    expect(dispatch).not.toContain('autoDownloadPolicy !== "never"');
    expect(resume).toContain("shouldAutoDownloadIncoming");
    expect(resume).toContain("isGroupInvitePending");
  });

  it("manual tap-to-download in 1:1 and group rooms does not consult the auto-download rule", () => {
    const direct = readFileSync(path.join(root, "app/ChatRoom.tsx"), "utf8");
    const group = readFileSync(path.join(root, "app/GroupRoom.tsx"), "utf8");
    expect(direct).toContain("downloadAttachment(attachmentId)");
    expect(group).toContain("downloadAttachment(attachmentId)");
    expect(direct).not.toContain("shouldAutoDownloadIncoming");
    expect(group).not.toContain("shouldAutoDownloadIncoming");
  });
});
