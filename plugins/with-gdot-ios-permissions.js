/**
 * Expo config plugin for FEAT-05 & FEAT-04 (iOS privacy strings, Bonjour services,
 * background modes, and BGTaskScheduler permitted identifiers).
 *
 * Ensures every Info.plist declaration required by iOS (Photo Library, Bluetooth,
 * Local Network + Bonjour mesh services, Remote Notifications, Background Fetch,
 * and BGTaskScheduler) is applied reproducibly on every expo prebuild.
 */
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { withInfoPlist } = require("@expo/config-plugins");

export const IOS_BACKGROUND_SYNC_TASK_ID = "com.gdotchat.app.background-sync";

export const IOS_REQUIRED_BONJOUR_SERVICES = ["_gdotmesh._tcp", "_gdot-mesh._tcp"];

export const IOS_REQUIRED_BACKGROUND_MODES = [
  "remote-notification",
  "fetch",
];

export const IOS_DEFAULT_PRIVACY_DESCRIPTIONS = {
  NSPhotoLibraryUsageDescription:
    "Allow GDOT chat to open your photos so you can send them. Location and camera details are removed before sending.",
  NSPhotoLibraryAddUsageDescription:
    "Allow GDOT chat to save received photos and videos to your photo library when you choose to export them.",
  NSBluetoothAlwaysUsageDescription:
    "Allow GDOT chat to discover and exchange end-to-end encrypted offline mesh messages with nearby phones over Bluetooth Low Energy.",
  NSLocalNetworkUsageDescription:
    "Allow GDOT chat to discover nearby devices on the same Wi-Fi, hotspot, or Apple peer-to-peer link for offline mesh messaging.",
};

function mergeUniqueStrings(existing, required) {
  const result = Array.isArray(existing) ? [...existing] : [];
  for (const item of required) {
    if (!result.includes(item)) {
      result.push(item);
    }
  }
  return result;
}

export function patchIosPermissionsInfoPlist(infoPlist) {
  for (const [key, value] of Object.entries(IOS_DEFAULT_PRIVACY_DESCRIPTIONS)) {
    if (!infoPlist[key]) {
      infoPlist[key] = value;
    }
  }

  infoPlist.NSBonjourServices = mergeUniqueStrings(
    infoPlist.NSBonjourServices,
    IOS_REQUIRED_BONJOUR_SERVICES,
  );

  infoPlist.UIBackgroundModes = mergeUniqueStrings(
    infoPlist.UIBackgroundModes,
    IOS_REQUIRED_BACKGROUND_MODES,
  );

  infoPlist.BGTaskSchedulerPermittedIdentifiers = mergeUniqueStrings(
    infoPlist.BGTaskSchedulerPermittedIdentifiers,
    [IOS_BACKGROUND_SYNC_TASK_ID],
  );

  return infoPlist;
}

export default function withGdotIosPermissions(config) {
  return withInfoPlist(config, (cfg) => {
    patchIosPermissionsInfoPlist(cfg.modResults);
    return cfg;
  });
}
