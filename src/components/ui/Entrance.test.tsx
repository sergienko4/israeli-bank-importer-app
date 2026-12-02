/**
 * Renderer tests for the entrance wrapper: it waits for the platform's motion
 * answer, animates when motion is allowed, and settles instantly when reduced.
 */
import { render, waitFor } from '@testing-library/react-native';
import { AccessibilityInfo, Animated, Text } from 'react-native';

import { Entrance } from './Entrance';

// The cold module graph measured 4.38 s for the first test, close to the suite
// default; the wider budget covers a slower runner.
jest.setTimeout(15_000);

jest.unmock('../../lib/useReducedMotion');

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

/**
 * Replaces the timing animation with a recorded fake.
 * @returns The start spy and the value the animation started from.
 */
function mockTiming(): { start: jest.Mock; valueAtStart: () => number } {
  const start = jest.fn();
  let valueAtStart = -1;
  jest.spyOn(Animated, 'timing').mockImplementation(((value: Animated.Value) => {
    valueAtStart = readValue(value);
    return { start, stop: jest.fn() } as unknown as ReturnType<typeof Animated.timing>;
  }) as typeof Animated.timing);
  return { start, valueAtStart: () => valueAtStart };
}

describe('Entrance', () => {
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
    const timing = jest.spyOn(Animated, 'timing');

    await render(
      <Entrance>
        <Text>Hello</Text>
      </Entrance>,
    );

    expect(timing).not.toHaveBeenCalled();
  });

  it('animates from the start once the platform allows motion', async () => {
    mockPlatform(false);
    const timing = mockTiming();
    const setValue = jest.spyOn(Animated.Value.prototype, 'setValue');

    await render(
      <Entrance>
        <Text>Hello</Text>
      </Entrance>,
    );

    await waitFor(() => {
      expect(timing.start).toHaveBeenCalled();
    });
    expect(timing.valueAtStart()).toBe(0);
    expect(setValue).not.toHaveBeenCalledWith(1);
  });

  it('settles instantly when reduced motion is requested', async () => {
    mockPlatform(true);
    const timing = jest.spyOn(Animated, 'timing');
    const setValue = jest.spyOn(Animated.Value.prototype, 'setValue');

    await render(
      <Entrance>
        <Text>Hello</Text>
      </Entrance>,
    );

    await waitFor(() => {
      expect(setValue).toHaveBeenCalledWith(1);
    });
    expect(timing).not.toHaveBeenCalled();
  });
});
