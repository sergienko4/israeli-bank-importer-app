/**
 * Mount entrance for small surfaces (pills, empty states): a gentle scale-in on
 * first render, honouring reduced motion by appearing at rest immediately.
 *
 * Only scale is animated. A mount animation that starts from opacity 0 can
 * leave real content invisible when the animation does not run, so every
 * surface is painted at full opacity from its first frame.
 */
import { useEffect, useState } from 'react';
import { Animated } from 'react-native';

import { spring } from '../theme/motion';
import { useReducedMotionState } from './useReducedMotion';

/** Animated scale to drive a mount-pop entrance. */
export interface MountPop {
  /** Spring scale from the starting value to 1. */
  scale: Animated.Value;
}

/**
 * Provides a scale value that settles to 1 once on mount. Starts at `from` and
 * springs once the platform says motion is allowed; settles instantly when
 * reduced motion is requested.
 * @param from - The starting scale. Defaults to 0.9.
 * @returns The animated scale.
 */
export function useMountPop(from = 0.9): MountPop {
  const { reduced: isReduced, known: isKnown } = useReducedMotionState();
  const [scale] = useState(() => new Animated.Value(from));

  useEffect(() => {
    // Wait for the platform answer: snapping to the resting value while the
    // answer is unknown would leave a motion-allowed device without its pop.
    if (!isKnown) {
      return undefined;
    }
    if (isReduced) {
      scale.setValue(1);
      return undefined;
    }
    const animation = Animated.spring(scale, {
      toValue: 1,
      useNativeDriver: true,
      ...spring.settle,
    });
    animation.start();
    return () => {
      animation.stop();
    };
  }, [scale, isReduced, isKnown]);

  return { scale };
}
