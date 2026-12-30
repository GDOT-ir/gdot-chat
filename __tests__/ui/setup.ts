

jest.mock("@/lib/i18n/pack-manifest", () => {
  const fixture = require("./locale-packs-fixture") as typeof import("./locale-packs-fixture");
  return fixture.localePackManifest();
});

jest.mock("expo-asset", () => {
  const fixture = require("./locale-packs-fixture") as typeof import("./locale-packs-fixture");
  return fixture.withLocaleAssets(jest.requireActual<typeof import("expo-asset")>("expo-asset"));
});

jest.mock("expo-file-system", () => {
  const fixture = require("./locale-packs-fixture") as typeof import("./locale-packs-fixture");
  return fixture.withLocaleFileSystem(jest.requireActual<typeof import("expo-file-system")>("expo-file-system"));
});

jest.mock("@/lib/i18n/pack-loader", () => {
  const fixture = require("./locale-packs-fixture") as typeof import("./locale-packs-fixture");
  return fixture.nativePackLoaderForJest();
});

jest.mock("@/components/voice-message-bubble", () => {
  const React = require("react");
  return {
    VoiceMessageBubble: (props: Record<string, unknown>) =>
      React.createElement("VoiceMessageBubble", props),
  };
});

jest.mock("@/components/video-message-bubble", () => {
  const React = require("react");
  return {
    VIDEO_BUBBLE_SIZE: 120,
    VIDEO_BUBBLE_PLAY_SCALE: 1.2,
    VideoMessageBubble: (props: Record<string, unknown>) =>
      React.createElement("VideoMessageBubble", props),
  };
});

jest.mock("@/components/video-message", () => {
  const React = require("react");
  const VideoMessage = React.forwardRef(function VideoMessage(_props: unknown, _ref: unknown) {
    return null;
  });
  return {
    VideoMessage,
  };
});

jest.mock("expo-video", () => {
  const React = require("react");
  return {
    useVideoPlayer: () => ({
      play: jest.fn(),
      pause: jest.fn(),
      replace: jest.fn(),
    }),
    VideoView: (props: Record<string, unknown>) =>
      React.createElement("VideoView", props),
  };
});

jest.mock("expo-camera", () => {
  const React = require("react");
  return {
    CameraView: React.forwardRef(function CameraView(props: Record<string, unknown>, ref: React.Ref<unknown>) {
      return React.createElement("CameraView", { ...props, ref });
    }),
    useCameraPermissions: () => [{ granted: true }, jest.fn(async () => ({ granted: true }))],
    useMicrophonePermissions: () => [{ granted: true }, jest.fn(async () => ({ granted: true }))],
  };
});

// GC-15: attachment pickers, photo re-encode and the share sheet (native modules).
jest.mock("expo-image-picker", () => ({
  launchImageLibraryAsync: jest.fn(async () => ({ canceled: true, assets: null })),
  launchCameraAsync: jest.fn(async () => ({ canceled: true, assets: null })),
  getCameraPermissionsAsync: jest.fn(async () => ({ granted: true, canAskAgain: true, status: "granted" })),
  requestCameraPermissionsAsync: jest.fn(async () => ({ granted: true, canAskAgain: true, status: "granted" })),
}));
jest.mock("expo-document-picker", () => ({
  getDocumentAsync: jest.fn(async () => ({ canceled: true, assets: null })),
}));
jest.mock("expo-image-manipulator", () => ({
  ImageManipulator: { manipulate: jest.fn() },
  SaveFormat: { JPEG: "jpeg", PNG: "png", WEBP: "webp" },
}));
jest.mock("expo-sharing", () => ({
  isAvailableAsync: jest.fn(async () => true),
  shareAsync: jest.fn(async () => undefined),
}));

jest.mock("expo-device", () => ({ modelName: "Test Phone 9", deviceName: "Test Phone", brand: "Test" }));

jest.mock("react-native-qrcode-svg", () => {
  const React = require("react");
  const QRCode = (props: Record<string, unknown>) => React.createElement("QRCode", props);
  QRCode.displayName = "QRCode";
  return QRCode;
});

jest.mock("expo-audio", () => {
  const recorder = {
    isRecording: false,
    uri: null as string | null,
    prepareToRecordAsync: jest.fn(async () => undefined),
    record: jest.fn(async () => {
      recorder.isRecording = true;
      recorder.uri = "file:///mock-voice.m4a";
    }),
    stop: jest.fn(async () => {
      recorder.isRecording = false;
    }),
  };
  return {
    RecordingPresets: { HIGH_QUALITY: {} },
    getRecordingPermissionsAsync: jest.fn(async () => ({ granted: true })),
    requestRecordingPermissionsAsync: jest.fn(async () => ({ granted: true })),
    setAudioModeAsync: jest.fn(async () => undefined),
    useAudioRecorder: () => recorder,
  };
});

jest.mock("@/lib/services/app-services", () => ({
  appServices: {},
}));


jest.mock("@/lib/crypto/pin-kek", () => ({
  APP_PIN_MIN_LENGTH: 8,
  APP_PIN_MAX_LENGTH: 128,
  validateAppPin: (pin: string) => {
    if (pin.length < 8) {
      const { AppAuthError } = require("@/lib/auth/app-auth-error");
      throw new AppAuthError(
        "PIN_INVALID",
        "App PIN must be at least 8 characters",
      );
    }
  },
}));


// Matchers come from any @testing-library/react-native import in tests.

jest.mock("@react-native-async-storage/async-storage", () =>
  require("@react-native-async-storage/async-storage/jest/async-storage-mock"),
);

jest.mock("expo-linear-gradient", () => {
  const React = require("react");
  return {
    LinearGradient: ({ children, ...props }: { children?: React.ReactNode }) =>
      React.createElement("LinearGradient", props, children),
  };
});

jest.mock("expo-haptics", () => ({
  impactAsync: jest.fn(async () => undefined),
  ImpactFeedbackStyle: { Light: "light", Medium: "medium", Heavy: "heavy" },
  notificationAsync: jest.fn(async () => undefined),
  NotificationFeedbackType: {
    Success: "success",
    Error: "error",
    Warning: "warning",
  },
}));

jest.mock("expo-router", () => {
  const router = {
    push: jest.fn(),
    replace: jest.fn(),
    back: jest.fn(),
    canGoBack: jest.fn(() => true),
  };
  return {
    useRouter: () => router,
    useLocalSearchParams: jest.fn(() => ({})),
    usePathname: jest.fn(() => "/"),
    useSegments: jest.fn(() => []),
    Link: ({ children }: { children: import("react").ReactNode }) => children,
    Stack: { Screen: () => null },
    router,
    // expo-router navigation hooks used by screens/hooks (no NavigationContainer in tests).
    useFocusEffect: (cb: () => void | (() => void)) => {
      const React = require("react");
      React.useEffect(() => {
        const cleanup = cb();
        return typeof cleanup === "function" ? cleanup : undefined;
      }, [cb]);
    },
    useNavigation: () => ({ dispatch: jest.fn(), addListener: jest.fn(() => jest.fn()), isFocused: () => true }),
    usePreventRemove: () => undefined,
    DarkTheme: { dark: true, colors: {} },
    DefaultTheme: { dark: false, colors: {} },
  };
});

// Official library mock (View-based KeyboardAvoidingView/KeyboardProvider, no native module),
// with a controllable keyboard state so tests can drive useKeyboardState.
jest.mock("react-native-keyboard-controller", () => {
  const base = require("react-native-keyboard-controller/jest");
  const keyboardTestState: {
    isVisible: boolean;
    height: number;
    progress?: number;
    /** Exact signed value, as reported by keyboard-controller. */
    rawHeight?: number;
  } = { isVisible: false, height: 0 };
  const shared = (get: () => number) => ({
    get value() {
      return get();
    },
    get() {
      return get();
    },
  });
  // The room layout reads the animated keyboard value; keep it in sync with the test state.
  const keyboardContext = {
    ...base.useKeyboardContext(),
    reanimated: {
      progress: shared(
        () => keyboardTestState.progress ?? (keyboardTestState.isVisible ? 1 : 0),
      ),
      height: shared(() => {
        if (keyboardTestState.rawHeight !== undefined) {
          return keyboardTestState.rawHeight;
        }
        const p =
          keyboardTestState.progress ?? (keyboardTestState.isVisible ? 1 : 0);
        return p > 0 ? -(keyboardTestState.height || 300) * p : 0;
      }),
    },
  };
  return {
    ...base,
    useKeyboardContext: () => keyboardContext,
    __keyboardTestState: keyboardTestState,
    useKeyboardState: (selector?: (s: typeof keyboardTestState) => unknown) =>
      selector ? selector(keyboardTestState) : keyboardTestState,
  };
});

jest.mock("@react-navigation/native", () => {
  const actual = jest.requireActual("@react-navigation/native");
  return {
    ...actual,
    useFocusEffect: (cb: () => void | (() => void)) => {
      const React = require("react");
      React.useEffect(() => {
        const cleanup = cb();
        return typeof cleanup === "function" ? cleanup : undefined;
      }, [cb]);
    },
  };
});

jest.mock("@shopify/flash-list", () => {
  const React = require("react");
  const { FlatList } = require("react-native");
  return {
    FlashList: React.forwardRef(function FlashList(props: object, ref: unknown) {
      return React.createElement(FlatList, { ...props, ref });
    }),
  };
});

jest.mock("react-native-worklets", () => require("react-native-worklets/src/mock"));

jest.mock("react-native-reanimated", () => {
  const Reanimated = require("react-native-reanimated/mock");
  Reanimated.default.call = () => {};
  return Reanimated;
});

jest.mock("react-native-safe-area-context", () => {
  const React = require("react");
  const inset = { top: 0, right: 0, bottom: 0, left: 0 };
  // Controllable copy so tests can simulate a device with a gesture bar.
  return {
    __safeAreaTestInsets: inset,
    SafeAreaProvider: ({ children }: { children: React.ReactNode }) => children,
    SafeAreaView: ({ children, ...props }: { children: React.ReactNode }) =>
      React.createElement("SafeAreaView", props, children),
    useSafeAreaInsets: () => inset,
  };
});

jest.mock("@expo/vector-icons/MaterialIcons", () => {
  const React = require("react");
  return {
    __esModule: true,
    default: (props: Record<string, unknown>) =>
      React.createElement("MaterialIcons", props),
  };
});

jest.mock("@expo/vector-icons", () => {
  const React = require("react");
  const Icon = (props: Record<string, unknown>) =>
    React.createElement("ExpoIcon", props);
  return {
    Ionicons: Icon,
    MaterialIcons: Icon,
    AntDesign: Icon,
  };
});

jest.mock("expo-symbols", () => ({
  SymbolView: () => null,
}));


jest.mock("@/lib/providers/app-lock-provider", () => {
  return {
    AppLockProvider: ({ children }: { children: import("react").ReactNode }) => children,
    useAppLock: () => ({
      isUnlocked: true,
      dbReady: true,
      lockEpoch: 0,
      unlock: jest.fn(async () => ({ ok: true })),
      lock: jest.fn(),
      beginSuppressBackgroundLock: jest.fn(),
      endSuppressBackgroundLock: jest.fn(),
    }),
  };
});

beforeEach(() => {
  jest.useFakeTimers({ advanceTimers: true });
  // GC-15: the composer's record mode / hint flag are persisted app-wide; start every test fresh.
  const input = require("@/stores/input-store") as typeof import("@/stores/input-store");
  input.useInputStore.setState({
    recordMode: input.DEFAULT_RECORD_MODE,
    recordHintSeen: false,
    focusedChatId: null,
  });
});

afterEach(() => {
  jest.useRealTimers();
  jest.clearAllMocks();
});

jest.mock("expo-localization", () => ({
  getLocales: () => [{ languageCode: "en", languageTag: "en-US", textDirection: "ltr" }],
  getCalendars: () => [{ calendar: "gregory", uses24hourClock: false }],
}));
