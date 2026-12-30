/**
 * Default device name (round 4 decision 3): the phone model from expo-device ("Pixel 8",
 * "iPhone 15"), falling back to "Mobile". Editable later (encrypted in the device list).
 */
import * as Device from "expo-device";

import { t } from "@/lib/i18n";
export const FALLBACK_DEVICE_NAME = t("devices.defaultName");
const MAX_LEN = 40;

export function defaultDeviceName(): string {
  const model = (Device.modelName?.trim() || Device.deviceName?.trim() || "").trim();
  if (!model) return FALLBACK_DEVICE_NAME;
  return model.length > MAX_LEN ? model.slice(0, MAX_LEN) : model;
}

/** "Tue, 8 Dec, 14:05" — when a pending device becomes active (local time). */
export function formatActivation(ms: number): string {
  return new Date(ms).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

/** "1 d 23 h" / "5 h 12 min" / "3 min" until `at` (≥ 0). */
export function formatCountdown(at: number, now: number): string {
  const mins = Math.max(0, Math.ceil((at - now) / 60000));
  const d = Math.floor(mins / 1440);
  const h = Math.floor((mins % 1440) / 60);
  const m = mins % 60;
  if (d > 0) return `${d} d ${h} h`;
  if (h > 0) return `${h} h ${m} min`;
  return `${m} min`;
}
