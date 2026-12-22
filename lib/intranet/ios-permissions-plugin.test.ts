import { describe, expect, it } from "vitest";

import {
  IOS_APS_ENV_VAR,
  IOS_BACKGROUND_SYNC_TASK_ID,
  IOS_REQUIRED_BACKGROUND_MODES,
  IOS_REQUIRED_BONJOUR_SERVICES,
  patchIosEntitlementsPlist,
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

  it("omits aps-environment when GDOT_IOS_APS_ENV is unset so unsigned Simulator CI builds succeed", () => {
    const entitlements: Record<string, unknown> = {};
    patchIosEntitlementsPlist(entitlements, {});
    expect(entitlements["aps-environment"]).toBeUndefined();

    patchIosEntitlementsPlist(entitlements, { [IOS_APS_ENV_VAR]: "   " });
    expect(entitlements["aps-environment"]).toBeUndefined();
  });

  it("sets aps-environment when GDOT_IOS_APS_ENV is development or production", () => {
    const devEnt: Record<string, unknown> = {};
    patchIosEntitlementsPlist(devEnt, { [IOS_APS_ENV_VAR]: "development" });
    expect(devEnt["aps-environment"]).toBe("development");

    const prodEnt: Record<string, unknown> = {};
    patchIosEntitlementsPlist(prodEnt, { [IOS_APS_ENV_VAR]: "PRODUCTION" });
    expect(prodEnt["aps-environment"]).toBe("production");
  });

  it("throws on invalid GDOT_IOS_APS_ENV values", () => {
    expect(() => patchIosEntitlementsPlist({}, { [IOS_APS_ENV_VAR]: "staging" })).toThrow(/Invalid GDOT_IOS_APS_ENV/);
  });
});
