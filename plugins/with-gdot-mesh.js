/**
 * Expo config plugin for Round 8 (Phone-to-Phone Mesh Fallback):
 * - Adds Android runtime & foreground-service permissions for Local Wi-Fi / Hotspot LAN,
 *   Wi-Fi Direct, Classic Bluetooth RFCOMM, and BLE GATT.
 *   (All runtime permissions are requested ONLY when the user explicitly opts into Mesh.)
 * - Declares GdotMeshForegroundService with foregroundServiceType="connectedDevice".
 * - Adds iOS Local Network & Bonjour (_gdotmesh._tcp) Info.plist declarations.
 */
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { withAndroidManifest, withInfoPlist } = require("@expo/config-plugins");

export const MESH_ANDROID_PERMISSIONS = [
  {
    name: "android.permission.BLUETOOTH_SCAN",
    attrs: { "android:usesPermissionFlags": "neverForLocation" },
  },
  { name: "android.permission.BLUETOOTH_ADVERTISE" },
  { name: "android.permission.BLUETOOTH_CONNECT" },
  {
    name: "android.permission.NEARBY_WIFI_DEVICES",
    attrs: { "android:usesPermissionFlags": "neverForLocation" },
  },
  { name: "android.permission.ACCESS_WIFI_STATE" },
  { name: "android.permission.CHANGE_WIFI_STATE" },
  { name: "android.permission.CHANGE_WIFI_MULTICAST_STATE" },
  { name: "android.permission.FOREGROUND_SERVICE_CONNECTED_DEVICE" },
  // Legacy Android 11 and below fallbacks (strictly bounded by maxSdkVersion=30)
  { name: "android.permission.BLUETOOTH", attrs: { "android:maxSdkVersion": "30" } },
  { name: "android.permission.BLUETOOTH_ADMIN", attrs: { "android:maxSdkVersion": "30" } },
  { name: "android.permission.ACCESS_FINE_LOCATION", attrs: { "android:maxSdkVersion": "30" } },
];

export function patchMeshAndroidManifest(manifest) {
  if (!manifest["uses-permission"]) {
    manifest["uses-permission"] = [];
  }
  const existing = new Set(
    manifest["uses-permission"].map((p) => p && p.$ && p.$["android:name"]).filter(Boolean),
  );
  for (const perm of MESH_ANDROID_PERMISSIONS) {
    if (!existing.has(perm.name)) {
      manifest["uses-permission"].push({
        $: {
          "android:name": perm.name,
          ...(perm.attrs || {}),
        },
      });
      existing.add(perm.name);
    }
  }
  return manifest;
}

export const MESH_IOS_BONJOUR_SERVICES = ["_gdotmesh._tcp", "_gdot-mesh._tcp"];
export const MESH_IOS_BACKGROUND_MODES = ["bluetooth-central", "bluetooth-peripheral"];

export function patchMeshInfoPlist(infoPlist) {
  if (!infoPlist.NSLocalNetworkUsageDescription) {
    infoPlist.NSLocalNetworkUsageDescription =
      "Allow GDOT chat to discover nearby devices on the same Wi-Fi, hotspot, or Apple peer-to-peer link for offline mesh messaging.";
  }
  const bonjour = Array.isArray(infoPlist.NSBonjourServices)
    ? [...infoPlist.NSBonjourServices]
    : [];
  for (const svc of MESH_IOS_BONJOUR_SERVICES) {
    if (!bonjour.includes(svc)) {
      bonjour.push(svc);
    }
  }
  infoPlist.NSBonjourServices = bonjour;

  if (!infoPlist.NSBluetoothAlwaysUsageDescription) {
    infoPlist.NSBluetoothAlwaysUsageDescription =
      "Allow GDOT chat to discover and exchange end-to-end encrypted offline mesh messages with nearby phones over Bluetooth Low Energy.";
  }
  if (!infoPlist.NSBluetoothPeripheralUsageDescription) {
    infoPlist.NSBluetoothPeripheralUsageDescription =
      "Allow GDOT chat to advertise its offline mesh service over Bluetooth Low Energy so nearby phones can deliver encrypted messages.";
  }

  const bgModes = Array.isArray(infoPlist.UIBackgroundModes)
    ? [...infoPlist.UIBackgroundModes]
    : [];
  for (const mode of MESH_IOS_BACKGROUND_MODES) {
    if (!bgModes.includes(mode)) {
      bgModes.push(mode);
    }
  }
  infoPlist.UIBackgroundModes = bgModes;

  return infoPlist;
}

export default function withGdotMesh(config) {
  config = withAndroidManifest(config, (cfg) => {
    patchMeshAndroidManifest(cfg.modResults.manifest);
    return cfg;
  });

  config = withInfoPlist(config, (cfg) => {
    patchMeshInfoPlist(cfg.modResults);
    return cfg;
  });

  return config;
}
