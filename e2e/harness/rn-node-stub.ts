export * from "../../lib/test/server-e2e/react-native-web-stub";
export const DevSettings = { reload: () => {} };
export const TurboModuleRegistry = { get: () => null, getEnforcing: () => ({}) };
export class NativeEventEmitter { addListener() { return { remove: () => {} }; } removeAllListeners() {} }
export const NativeModules: Record<string, unknown> = {};
export const Linking = { addEventListener: () => ({ remove: () => {} }), getInitialURL: async () => null };
// Extra exports pulled in by the i18n packs and expo-asset when bundling peer-bridge for Node.
export const I18nManager = { isRTL: false, allowRTL: () => {}, forceRTL: () => {}, swapLeftAndRightInRTL: () => {}, doLeftAndRightSwapInRTL: true };
export const AssetRegistry = { registerAsset: () => 1, getAssetByID: () => null };
export const AppRegistry = { registerComponent: () => {}, runApplication: () => {} };
export const LogBox = { ignoreLogs: () => {}, ignoreAllLogs: () => {}, install: () => {}, uninstall: () => {} };
