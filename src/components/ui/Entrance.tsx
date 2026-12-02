/**
 * Entrance animation wrapper: slides its children up into place on mount, with
 * an optional stagger derived from a list index. Uses the built-in Animated API
 * (native driver) so it runs smoothly without extra native dependencies, and
 * collapses to an instant appearance when reduced motion is requested.
 *
 * Only the transform is animated. Content is painted at full opacity from the
 * first frame, because a mount fade that fails to run would leave the screen
 * permanently blank.
 */
import type { ReactElement, ReactNode } from 'react';
import { useEffect, useState } from 'react';
import type { StyleProp, ViewStyle } from 'react-native';
import { Animated } from 'react-native';

import { useReducedMotionState } from '../../lib/useReducedMotion';
import { durations, easing, motionDuration, staggerDelay } from '../../theme/motion';

interface EntranceProps {
  /** Content to animate in. */
  children: ReactNode;
  /** Position in a list; scales the start delay for a stagger effect. */
  index?: number;
  /** Vertical (default) or horizontal slide. */
  axis?: 'x' | 'y';
  /** Travel distance in px. Default 14. */
  distance?: number;
  /** Extra style on the animated container. */
  style?: StyleProp<ViewStyle>;
}

/**
 * Animates children in with a short slide.
 * @param props - Entrance configuration.
 * @returns The animated container element.
 */
export function Entrance({
  children,
  index = 0,
  axis = 'y',
  distance = 14,
  style,
}: Readonly<EntranceProps>): ReactElement {
  const { reduced: reducedMotion, known: motionKnown } = useReducedMotionState();
  const [progress] = useState(() => new Animated.Value(0));

  useEffect(() => {
    // Wait for the platform answer: seeding from the unknown reduced default
    // would settle at the resting position, so a motion-allowed device would
    // never see the entrance.
    if (!motionKnown) {
      return undefined;
    }
    if (reducedMotion) {
      progress.setValue(1);
      return undefined;
    }

    const animation = Animated.timing(progress, {
      toValue: 1,
      duration: motionDuration(durations.slow, reducedMotion),
      delay: staggerDelay(index, reducedMotion),
      easing: easing.decelerate,
      useNativeDriver: true,
    });
    animation.start();
    return () => {
      animation.stop();
    };
  }, [progress, index, reducedMotion, motionKnown]);

  const translate = progress.interpolate({ inputRange: [0, 1], outputRange: [distance, 0] });
  // Opacity is deliberately not animated: a native-driven fade that fails to
  // start (for example while the parent screen is still transitioning) leaves
  // real content invisible with no way for the user to bring it back. The
  // entrance is a short slide, so the content is on screen from the first frame.
  return (
    <Animated.View
      style={[
        {
          transform: [axis === 'x' ? { translateX: translate } : { translateY: translate }],
        },
        style,
      ]}
    >
      {children}
    </Animated.View>
  );
}
