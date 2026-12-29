import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { StyleSheet, View } from "react-native";

function MessageSeparator() {
  return <View testID="room-message-separator" style={styles.separator} />;
}

/**
 * Shared FlashList configuration for 1:1 and group chats.
 * Bottom spacing sits outside the list because FlashList's bottom alignment only accounts for
 * the top offset and item heights. Separators put space between message cells only.
 */
export const ROOM_MESSAGE_LIST_PROPS = {
  style: { marginBottom: 16 },
  contentContainerStyle: {
    paddingTop: 16,
    paddingHorizontal: 16,
    paddingBottom: 0,
  },
  ItemSeparatorComponent: MessageSeparator,
  maintainVisibleContentPosition: {
    startRenderingFromBottom: true,
    autoscrollToBottomThreshold: 0.2,
    animateAutoScrollToBottom: false,
  },
  keyboardShouldPersistTaps: "handled",
} as const;

type Registry = {
  update: (id: string, pending: boolean) => void;
  visible: boolean;
};

const InitialContentContext = createContext<Registry | null>(null);
const INITIAL_CONTENT_TIMEOUT_MS = 1000;

/** Registers an initial asynchronous source; later updates never hide the conversation again. */
export function useRoomInitialLoading(loading: boolean) {
  const registry = useContext(InitialContentContext);
  const id = useId();
  const update = registry?.update;
  useLayoutEffect(() => {
    update?.(id, loading);
  }, [id, loading, update]);
  useLayoutEffect(
    () => () => {
      update?.(id, false);
    },
    [id, update],
  );
}

export function RoomInitialContentProvider({
  children,
  resetKey,
}: {
  children: ReactNode;
  resetKey: string;
}) {
  const pending = useRef(new Set<string>());
  const [revealedKey, setRevealedKey] = useState<string | null>(null);
  const keyRef = useRef(resetKey);
  const visible = revealedKey === resetKey;

  useLayoutEffect(() => {
    keyRef.current = resetKey;
  }, [resetKey]);

  const [revision, setRevision] = useState(0);
  const update = useCallback((id: string, loading: boolean) => {
    const had = pending.current.has(id);
    if (had === loading) return;
    if (loading) pending.current.add(id);
    else pending.current.delete(id);
    setRevision((v) => v + 1);
  }, []);

  useLayoutEffect(() => {
    if (!visible && pending.current.size === 0) {
      setRevealedKey(resetKey);
    }
  }, [visible, resetKey, revision]);

  useEffect(() => {
    if (visible) return;
    const timer = setTimeout(
      () => setRevealedKey(keyRef.current),
      INITIAL_CONTENT_TIMEOUT_MS,
    );
    return () => clearTimeout(timer);
  }, [resetKey, visible]);

  const value = useMemo(() => ({ update, visible }), [update, visible]);
  return (
    <InitialContentContext.Provider value={value}>
      {children}
    </InitialContentContext.Provider>
  );
}

/** Keeps the message list laid out but invisible until initial messages and banners settle. */
export function RoomMessageListArea({
  children,
  hold = false,
}: {
  children: ReactNode;
  hold?: boolean;
}) {
  const registry = useContext(InitialContentContext);
  const hidden = (registry ? !registry.visible : false) || hold;
  return (
    <View
      style={[
        styles.area,
        hidden ? styles.hidden : styles.visible,
      ]}
    >
      {children}
    </View>
  );
}

/** Tracks completion of one asynchronous banner source per conversation. */
export function useRoomSourceLoading(enabled: boolean, key: string) {
  const [settled, setSettled] = useState<string | null>(null);
  const markSettled = useCallback(() => setSettled(key), [key]);
  useRoomInitialLoading(enabled && settled !== key);
  return markSettled;
}

const styles = StyleSheet.create({
  separator: { height: 12 },
  area: { flex: 1 },
  hidden: { opacity: 0 },
  visible: { opacity: 1 },
});
