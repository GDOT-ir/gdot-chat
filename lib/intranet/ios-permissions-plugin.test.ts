import { describe, expect, it } from "vitest";

import {
  IOS_BACKGROUND_SYNC_TASK_ID,
  IOS_REQUIRED_BACKGROUND_MODES,
  IOS_REQUIRED_BONJOUR_SERVICES,
  patchIosPermissionsInfoPlist,
} from "../../plugins/with-gdot-ios-permissions.js";

describe("with-gdot-ios-permissions config plugin", () => {
  it("populates all required privacy strings, Bonjour services, background modes, and BGTask IDs", () => {
    const plist: Record<string, unknown> = {};
    patchIosPermissionsInfoPlist(plist);

    expect(typeof plist.NSPhotoLibraryUsageDescription).toBe("string");
    expect(typeof plist.NSPhotoLibraryAddUsageDescription).toBe("string");
    expect(typeof plist.NSBluetoothAlwaysUsageDescription).toBe("string");
    expect(typeof plist.NSLocalNetworkUsageDescription).toBe("string");
    expect(plist.NSBonjourServices).toEqual(IOS_REQUIRED_BONJOUR_SERVICES);
    expect(plist.UIBackgroundModes).toEqual(IOS_REQUIRED_BACKGROUND_MODES);
    expect(plist.BGTaskSchedulerPermittedIdentifiers).toEqual([IOS_BACKGROUND_SYNC_TASK_ID]);
  });

  it("preserves existing custom descriptions and merges array entries without duplicates", () => {
    const plist: Record<string, unknown> = {
      NSPhotoLibraryUsageDescription: "Custom photo description",
      NSBonjourServices: ["_gdotmesh._tcp", "_custom._tcp"],
      UIBackgroundModes: ["bluetooth-central", "fetch"],
      BGTaskSchedulerPermittedIdentifiers: [IOS_BACKGROUND_SYNC_TASK_ID],
    };

    patchIosPermissionsInfoPlist(plist);

    expect(plist.NSPhotoLibraryUsageDescription).toBe("Custom photo description");
    expect(plist.NSBonjourServices).toEqual(["_gdotmesh._tcp", "_custom._tcp", "_gdot-mesh._tcp"]);
    expect(plist.UIBackgroundModes).toEqual(["bluetooth-central", "fetch", "remote-notification"]);
    expect(plist.BGTaskSchedulerPermittedIdentifiers).toEqual([IOS_BACKGROUND_SYNC_TASK_ID]);
  });
});
