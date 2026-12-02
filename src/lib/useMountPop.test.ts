/**
 * Renderer tests for the mount-pop hook: it waits for the platform's motion
 * answer, springs when motion is allowed, and settles instantly when reduced.
 */
import { renderHook, waitFor } from '@testing-library/react-native';
import { AccessibilityInfo, Animated } from 'react-native';

import { useMountPop } from './useMountPop';

// The cold module graph measured 1.15 s warm for the first test; the wider
// budget covers the same cold-start class as the other renderer tests.
jest.setTimeout(15_000);

jest.unmock('./useReducedMotion');

/**
 * Mocks the platform read and event subscription.
 * @param answer - What the platform reports.
 * @returns The remove spy.
 */
function mockPlatform(answer: boolean): { remove: jest.Mock } {
  const remove = jest.fn();
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(answer);
  const addEventListener = jest.spyOn(AccessibilityInfo, 'addEventListener');
  const implementation = (): { remove: jest.Mock } => ({ remove });
  addEventListener.mockImplementation(
    implementation as unknown as typeof AccessibilityInfo.addEventListener,
  );
  return { remove };
}

/**
 * Reads an animated value synchronously.
 * @param value - The value to read.
 * @returns Its current number.
 */
function readValue(value: Animated.Value): number {
  return (value as unknown as { __getValue: () => number }).__getValue();
}

describe('useMountPop', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('does not start before the platform answers', async () => {
    jest
      .spyOn(AccessibilityInfo, 'isReduceMotionEnabled')
      .mockReturnValue(new Promise(() => undefined));
    jest.spyOn(AccessibilityInfo, 'addEventListener').mockReturnValue({
      remove: jest.fn(),
    } as unknown as ReturnType<typeof AccessibilityInfo.addEventListener>);
    const spring = jest.spyOn(Animated, 'spring');

    await renderHook(() => useMountPop());

    expect(spring).not.toHaveBeenCalled();
  });

  it('springs from the start once the platform allows motion', async () => {
    mockPlatform(false);
    const start = jest.fn();
    let valueAtStart = -1;
    jest.spyOn(Animated, 'spring').mockImplementation(((value: Animated.Value) => {
      valueAtStart = readValue(value);
      return { start, stop: jest.fn() } as unknown as ReturnType<typeof Animated.spring>;
    }) as typeof Animated.spring);

    await renderHook(() => useMountPop());

    await waitFor(() => {
      expect(start).toHaveBeenCalled();
    });
    expect(valueAtStart).toBe(0.9);
  });

  it('settles at rest when reduced motion is requested', async () => {
    mockPlatform(true);
    const spring = jest.spyOn(Animated, 'spring');
    const setValue = jest.spyOn(Animated.Value.prototype, 'setValue');

    await renderHook(() => useMountPop());

    await waitFor(() => {
      expect(setValue).toHaveBeenCalledWith(1);
    });
    expect(spring).not.toHaveBeenCalled();
  });
});
