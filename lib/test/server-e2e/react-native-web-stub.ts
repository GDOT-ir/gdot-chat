// Same stub as unit tests, but Platform.OS = "web" so httpFetch uses fetch()
// (node has no XMLHttpRequest).
export {
  ActivityIndicator,
  Alert,
  AppState,
  Dimensions,
  FlatList,
  KeyboardAvoidingView,
  PixelRatio,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "../react-native-stub";
export const Platform = {
  OS: "web",
  select: <T>(spec: { ios?: T; android?: T; web?: T; default?: T; native?: T }) =>
    spec.web ?? spec.default,
};
