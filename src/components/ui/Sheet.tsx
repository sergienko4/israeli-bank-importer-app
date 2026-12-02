/**
 * Bottom sheet modal: a themed panel that springs up from the bottom over a
 * fading backdrop, with a grab handle and optional title. Stays mounted during
 * the close animation so the exit is smooth. Built on the Animated API + Modal,
 * and honors reduced motion by snapping open/closed.
 *
 * The panel is pinned to `bottom: 0`, which is exactly where the keyboard
 * appears, so it is wrapped in a keyboard-sticky view: without that the OTP
 * field a caller puts in here is covered by the IME the moment it is focused.
 *
 * Being lifted also shrinks the room the panel has to grow into, so its height
 * cap is measured against the space above the keyboard rather than the whole
 * window; budgeting against the window pushes a tall panel off the top instead.
 *
 * The body scrolls but deliberately does not auto-scroll a focused input into
 * view: the panel is already translated clear of the IME, so a keyboard-aware
 * scroller nested here would subtract the keyboard a second time and over-
 * scroll. Sheets are for short content — a form long enough to need per-field
 * scrolling belongs on a {@link Screen} instead.
 */
import type { ReactElement, ReactNode } from 'react';
import { useEffect, useRef, useState } from 'react';
import {
  Animated,
  Keyboard,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import { KeyboardStickyView, useKeyboardState } from 'react-native-keyboard-controller';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { haptics } from '../../lib/haptics';
import { computeSheetMaxHeight, computeStickyFooterOffset } from '../../lib/keyboardInset';
import { useReducedMotionState } from '../../lib/useReducedMotion';
import { durations, easing, motionDuration, spring } from '../../theme/motion';
import { useTheme } from '../../theme/ThemeContext';
import { spacing } from '../../theme/tokens';

interface SheetProps {
  /** Whether the sheet is open. */
  visible: boolean;
  /** Called when the backdrop or hardware back is used to dismiss. */
  onClose: () => void;
  /** Called when the modal has finished presenting. */
  onShow?: () => void;
  /** Optional sheet title. */
  title?: string;
  /** Sheet content. */
  children: ReactNode;
}

/** Leaves the sheet short enough that the screen behind stays recognisable. */
const SHEET_MAX_HEIGHT_RATIO = 0.8;

/**
 * Opens the sheet, snapping when reduced motion is requested.
 * @param progress - The animation progress.
 * @param reducedMotion - Whether animations should collapse.
 */
function openSheet(progress: Animated.Value, reducedMotion: boolean): void {
  if (reducedMotion) {
    progress.setValue(1);
    return;
  }
  Animated.spring(progress, { toValue: 1, useNativeDriver: true, ...spring.sheet }).start();
}

/**
 * Closes the sheet, snapping when reduced motion is requested.
 * @param progress - The animation progress.
 * @param reducedMotion - Whether animations should collapse.
 * @param onClosed - Called once the sheet can unmount.
 */
function closeSheet(progress: Animated.Value, reducedMotion: boolean, onClosed: () => void): void {
  // Dismiss before animating out: leaving the IME up means it lingers over
  // whatever screen is revealed behind the closing sheet.
  Keyboard.dismiss();
  if (reducedMotion) {
    progress.setValue(0);
    onClosed();
    return;
  }
  Animated.timing(progress, {
    toValue: 0,
    duration: motionDuration(durations.base, reducedMotion),
    easing: easing.accelerate,
    useNativeDriver: true,
  }).start(({ finished }) => {
    if (finished) {
      onClosed();
    }
  });
}

/** Inputs for {@link useSheetTransition}. */
interface SheetTransitionOptions {
  /** Whether the sheet should be open. */
  visible: boolean;
  /** Whether animations should collapse. */
  reducedMotion: boolean;
  /** Whether the platform answer is known. */
  motionKnown: boolean;
  /** The animation progress. */
  progress: Animated.Value;
}

/**
 * Drives the sheet's open and close transitions.
 * @param options - The transition inputs.
 * @returns Whether the sheet should stay mounted.
 */
function useSheetTransition({
  visible,
  reducedMotion,
  motionKnown,
  progress,
}: SheetTransitionOptions): boolean {
  const [mounted, setMounted] = useState(visible && motionKnown);
  const previousVisible = useRef(false);
  const pendingOpen = useRef(false);

  useEffect(() => {
    const wasVisible = previousVisible.current;
    previousVisible.current = visible;

    if (visible && !wasVisible) {
      haptics.light();
      pendingOpen.current = true;
    }

    // Wait for the platform answer before mounting or animating: the
    // conservative reduced default would otherwise snap every fresh sheet open,
    // and a hidden modal could take a tap or focus its content.
    if (pendingOpen.current && visible) {
      if (!motionKnown) {
        return;
      }
      pendingOpen.current = false;
      setMounted(true);
      openSheet(progress, reducedMotion);
      return;
    }

    if (!visible && wasVisible) {
      pendingOpen.current = false;
      closeSheet(progress, reducedMotion, () => {
        setMounted(false);
      });
    }
  }, [visible, progress, reducedMotion, motionKnown]);

  return mounted;
}

/**
 * Renders an animated bottom sheet.
 * @param props - Sheet configuration.
 * @returns The sheet element, or null while fully closed.
 */
export function Sheet({
  visible,
  onClose,
  onShow,
  title,
  children,
}: Readonly<SheetProps>): ReactElement | null {
  const theme = useTheme();
  const { reduced: reducedMotion, known: motionKnown } = useReducedMotionState();
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();
  const keyboardHeight = useKeyboardState((state) => state.height);
  const [progress] = useState(() => new Animated.Value(0));
  const mounted = useSheetTransition({ visible, reducedMotion, motionKnown, progress });

  if (!mounted) {
    return null;
  }

  return (
    <Modal
      transparent
      visible
      animationType="none"
      statusBarTranslucent
      onRequestClose={onClose}
      onShow={onShow}
    >
      <Animated.View
        style={[
          StyleSheet.absoluteFill,
          { backgroundColor: theme.colors.overlay, opacity: progress },
        ]}
      >
        <Pressable
          style={StyleSheet.absoluteFill}
          accessibilityRole="button"
          accessibilityLabel="Close sheet"
          onPress={onClose}
        />
      </Animated.View>
      <KeyboardStickyView
        style={styles.anchor}
        offset={{ closed: 0, opened: computeStickyFooterOffset(insets.bottom) }}
      >
        <Animated.View
          style={[
            styles.sheet,
            {
              maxHeight: computeSheetMaxHeight({
                windowHeight,
                keyboardHeight,
                ratio: SHEET_MAX_HEIGHT_RATIO,
              }),
              backgroundColor: theme.colors.surface,
              borderTopLeftRadius: theme.radius.xl,
              borderTopRightRadius: theme.radius.xl,
              paddingBottom: (insets.bottom || theme.spacing.md) + theme.spacing.sm,
              transform: [
                { translateY: progress.interpolate({ inputRange: [0, 1], outputRange: [560, 0] }) },
              ],
            },
          ]}
        >
          <View style={[styles.handle, { backgroundColor: theme.colors.textMuted }]} />
          {title ? (
            <Text
              accessibilityRole="header"
              style={[theme.typography.h2, styles.title, { color: theme.colors.text }]}
            >
              {title}
            </Text>
          ) : null}
          <ScrollView
            style={styles.body}
            contentContainerStyle={styles.bodyContent}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
          >
            {children}
          </ScrollView>
        </Animated.View>
      </KeyboardStickyView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  anchor: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
  },
  sheet: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.sm,
  },
  body: { flexShrink: 1 },
  bodyContent: { flexGrow: 1 },
  handle: {
    width: 40,
    height: 4,
    borderRadius: 2,
    alignSelf: 'center',
    marginBottom: spacing.md,
  },
  title: { marginBottom: spacing.md },
});
