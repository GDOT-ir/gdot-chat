/**
 * Expo config plugin for FEAT-05, FEAT-04 & D-01 (iOS privacy strings, Bonjour services,
 * background modes, BGTaskScheduler permitted identifiers, and env-gated APNs entitlement).
 *
 * Ensures every Info.plist declaration required by iOS (Photo Library, Bluetooth,
 * Local Network + Bonjour mesh services, Remote Notifications, Background Fetch,
 * and BGTaskScheduler) is applied reproducibly on every expo prebuild.
 *
 * Sets aps-environment ONLY when GDOT_IOS_APS_ENV is set to "development" or "production"
 * so unsigned Simulator CI builds continue passing with zero provisioning errors.
 */
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { withEntitlementsPlist, withInfoPlist } = require("@expo/config-plugins");

export const IOS_BACKGROUND_SYNC_TASK_ID = "com.gdotchat.app.background-sync";

export const IOS_REQUIRED_BONJOUR_SERVICES = ["_gdotmesh._tcp", "_gdot-mesh._tcp"];

export const IOS_REQUIRED_BACKGROUND_MODES = [
  "remote-notification",
  "fetch",
];

export const IOS_APS_ENV_VAR = "GDOT_IOS_APS_ENV";
export const IOS_VALID_APS_ENVS = ["development", "production"];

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

/**
 * @param {Record<string, unknown>} entitlements
 * @param {Record<string, string | undefined>} [env]
 */
export function patchIosEntitlementsPlist(entitlements, env = process.env) {
  const raw = typeof env?.[IOS_APS_ENV_VAR] === "string" ? env[IOS_APS_ENV_VAR].trim().toLowerCase() : "";
  if (!raw) {
    return entitlements;
  }
  if (!IOS_VALID_APS_ENVS.includes(raw)) {
    throw new Error(
      `Invalid ${IOS_APS_ENV_VAR}="${env[IOS_APS_ENV_VAR]}". Expected one of: ${IOS_VALID_APS_ENVS.join(", ")}.`,
    );
  }
  entitlements["aps-environment"] = raw;
  return entitlements;
}

export default function withGdotIosPermissions(config) {
  config = withInfoPlist(config, (cfg) => {
    patchIosPermissionsInfoPlist(cfg.modResults);
    return cfg;
  });
  config = withEntitlementsPlist(config, (cfg) => {
    patchIosEntitlementsPlist(cfg.modResults, process.env);
    return cfg;
  });
  return config;
}
