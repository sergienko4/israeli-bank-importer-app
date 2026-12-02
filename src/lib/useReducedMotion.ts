import { useEffect, useState } from 'react';
import { AccessibilityInfo } from 'react-native';

/** How long to wait for the platform before falling back to reduced motion. */
const READ_TIMEOUT_MS = 1000;

/** The platform Reduce Motion answer and whether it has arrived. */
export interface ReducedMotionState {
  /** True when non-essential animations should complete instantly. */
  reduced: boolean;
  /** True once the platform has answered; false until then. */
  known: boolean;
}

/**
 * Subscribes to the platform Reduce Motion answer.
 *
 * A read that hangs settles on reduced motion after {@link READ_TIMEOUT_MS}, so
 * a surface waiting for the answer cannot stay hidden. A change event wins over
 * an older read result.
 * @param onChange - Receives the answer once, then on every change.
 * @returns The unsubscribe function.
 */
function subscribeToReducedMotion(onChange: (reduced: boolean) => void): () => void {
  let isActive = true;
  let eventSeen = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settle = (reduced: boolean): void => {
    if (!isActive) {
      return;
    }
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    onChange(reduced);
  };

  timer = setTimeout(() => {
    settle(true);
  }, READ_TIMEOUT_MS);

  void AccessibilityInfo.isReduceMotionEnabled()
    .then((enabled) => {
      if (!eventSeen) {
        settle(enabled);
      }
    })
    .catch(() => {
      if (!eventSeen) {
        settle(true);
      }
    });

  const subscription = AccessibilityInfo.addEventListener('reduceMotionChanged', (enabled) => {
    eventSeen = true;
    settle(enabled);
  });
  return () => {
    isActive = false;
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    subscription.remove();
  };
}

/**
 * Reads the platform Reduce Motion preference and updates when it changes.
 *
 * Starts reduced and unknown until the platform answers, so a device that asks
 * for reduced motion never animates on its first mount. A one-shot animation
 * must wait for {@link ReducedMotionState.known} before choosing its start
 * value; otherwise it settles at its end state and never plays for a device
 * that allows motion.
 * @returns The current answer and whether it is known.
 */
export function useReducedMotionState(): ReducedMotionState {
  const [state, setState] = useState<ReducedMotionState>({ reduced: true, known: false });

  useEffect(
    () =>
      subscribeToReducedMotion((reduced) => {
        setState({ reduced, known: true });
      }),
    [],
  );

  return state;
}

/**
 * Reads the platform Reduce Motion preference and updates when it changes.
 * @returns True when non-essential animations should complete instantly.
 */
export function useReducedMotion(): boolean {
  return useReducedMotionState().reduced;
}
