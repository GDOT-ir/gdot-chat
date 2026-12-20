export * from "../../lib/test/server-e2e/react-native-web-stub";
export const DevSettings = { reload: () => {} };
export const TurboModuleRegistry = { get: () => null, getEnforcing: () => ({}) };
export class NativeEventEmitter { addListener() { return { remove: () => {} }; } removeAllListeners() {} }
export const NativeModules: Record<string, unknown> = {};
export const Linking = { addEventListener: () => ({ remove: () => {} }), getInitialURL: async () => null };
