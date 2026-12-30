import { requireOptionalNativeModule } from "expo-modules-core";

export interface NativePirSession {
  sessionHandle: number;
  yBodyBase64: string;
}

export interface NativeDecryptedSlot {
  online: boolean;
  lastActiveBucketUnixS: number;
}

interface GdotPirNativeModule {
  encryptSlot(profileKeyBase64: string, slotIndex: number, online: boolean, unixS: number): string;
  decryptSlot(profileKeyBase64: string, slotIndex: number, slotBase64: string): NativeDecryptedSlot;
  createSessionAsync(wSeedBase64: string): Promise<NativePirSession>;
  buildRegisteredQuery(sessionHandle: number, numSlots: number, slotIndex: number): string;
  buildStatelessQuery(sessionHandle: number, numSlots: number, slotIndex: number): string;
  extractSlot(sessionHandle: number, responseBase64: string): string;
  freeSession(sessionHandle: number): void;
}

const Native = requireOptionalNativeModule<GdotPirNativeModule>("GdotPir");

export function isNativePirAvailable(): boolean { return Native !== null; }
export function nativeEncryptSlot(profileKeyBase64: string, slotIndex: number, online: boolean, unixS: number): string {
  if (!Native) throw new Error("GdotPir native module unavailable");
  return Native.encryptSlot(profileKeyBase64, slotIndex, online, unixS);
}
export function nativeDecryptSlot(profileKeyBase64: string, slotIndex: number, slotBase64: string): NativeDecryptedSlot {
  if (!Native) throw new Error("GdotPir native module unavailable");
  return Native.decryptSlot(profileKeyBase64, slotIndex, slotBase64);
}
export function nativeCreateSession(wSeedBase64: string): Promise<NativePirSession> {
  if (!Native) return Promise.reject(new Error("GdotPir native module unavailable"));
  return Native.createSessionAsync(wSeedBase64);
}
export function nativeBuildRegisteredQuery(sessionHandle: number, numSlots: number, slotIndex: number): string {
  if (!Native) throw new Error("GdotPir native module unavailable");
  return Native.buildRegisteredQuery(sessionHandle, numSlots, slotIndex);
}
export function nativeBuildStatelessQuery(sessionHandle: number, numSlots: number, slotIndex: number): string {
  if (!Native) throw new Error("GdotPir native module unavailable");
  return Native.buildStatelessQuery(sessionHandle, numSlots, slotIndex);
}
export function nativeExtractSlot(sessionHandle: number, responseBase64: string): string {
  if (!Native) throw new Error("GdotPir native module unavailable");
  return Native.extractSlot(sessionHandle, responseBase64);
}
export function nativeFreeSession(sessionHandle: number): void {
  if (Native) Native.freeSession(sessionHandle);
}
