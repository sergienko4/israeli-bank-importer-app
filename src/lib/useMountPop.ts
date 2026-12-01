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
import { useReducedMotion } from './useReducedMotion';

/** Animated scale to drive a mount-pop entrance. */
export interface MountPop {
  /** Spring scale from the starting value to 1. */
  scale: Animated.Value;
}

/**
 * Provides a scale value that settles to 1 once on mount. Under reduced motion
 * it starts (and stays) at the resting value.
 * @param from - The starting scale. Defaults to 0.9.
 * @returns The animated scale.
 */
export function useMountPop(from = 0.9): MountPop {
  const isReduced = useReducedMotion();
  const [scale] = useState(() => new Animated.Value(isReduced ? 1 : from));

  useEffect(() => {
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
  }, [scale, isReduced]);

  return { scale };
}
