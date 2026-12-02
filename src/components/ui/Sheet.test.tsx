/**
 * Renderer tests for the sheet's open animation: it waits for the platform's
 * motion answer, springs open when motion is allowed, snaps open when reduced
 * motion is requested, and mounts after the 1 s read deadline.
 */
import { act, render, screen, waitFor } from '@testing-library/react-native';
import type * as ReactModule from 'react';
import { AccessibilityInfo, Animated, Text } from 'react-native';

import { ThemeProvider } from '../../theme/ThemeContext';
import { Sheet } from './Sheet';

// The real Modal and keyboard host dominate the cold module graph: the first
// test measured 8.95 s in a cold coverage run. The file tests the transition,
// not the modal, so it keeps a budget above the suite default.
jest.setTimeout(30_000);

jest.unmock('../../lib/useReducedMotion');

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
jest.mock('react-native-keyboard-controller', () => {
  const { createElement } = jest.requireActual<{
    createElement: (
      type: ReactModule.ComponentType<Record<string, unknown>>,
      props?: Record<string, unknown> | null,
      ...children: ReactModule.ReactNode[]
    ) => ReactModule.ReactElement;
  }>('react');
  const { View } = jest.requireActual<{
    View: ReactModule.ComponentType<Record<string, unknown>>;
  }>('react-native');
  const Wrapper = ({ children }: { children: ReactModule.ReactNode }) =>
    createElement(View, null, children);
  return {
    KeyboardStickyView: Wrapper,
    useKeyboardState: (selector: (state: { height: number }) => unknown) => selector({ height: 0 }),
  };
});

/**
 * Mocks the platform read and event subscription.
 * @param answer - What the platform reports.
 */
function mockPlatform(answer: boolean): void {
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(answer);
  jest.spyOn(AccessibilityInfo, 'addEventListener').mockReturnValue({
    remove: jest.fn(),
  } as unknown as ReturnType<typeof AccessibilityInfo.addEventListener>);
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
 * Renders an open sheet.
 * @returns The render result.
 */
async function renderSheet(): Promise<ReturnType<typeof render>> {
  return render(
    <ThemeProvider>
      <Sheet visible onClose={jest.fn()} title="Title">
        <Text>Body</Text>
      </Sheet>
    </ThemeProvider>,
  );
}

describe('Sheet', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('does not spring before the platform answers', async () => {
    jest
      .spyOn(AccessibilityInfo, 'isReduceMotionEnabled')
      .mockReturnValue(new Promise(() => undefined));
    jest.spyOn(AccessibilityInfo, 'addEventListener').mockReturnValue({
      remove: jest.fn(),
    } as unknown as ReturnType<typeof AccessibilityInfo.addEventListener>);
    const spring = jest.spyOn(Animated, 'spring');

    await renderSheet();

    expect(spring).not.toHaveBeenCalled();
    expect(screen.queryByText('Body')).toBeNull();
  });

  it('mounts and snaps when the platform read times out', async () => {
    jest.useFakeTimers();
    jest
      .spyOn(AccessibilityInfo, 'isReduceMotionEnabled')
      .mockReturnValue(new Promise(() => undefined));
    jest.spyOn(AccessibilityInfo, 'addEventListener').mockReturnValue({
      remove: jest.fn(),
    } as unknown as ReturnType<typeof AccessibilityInfo.addEventListener>);
    const spring = jest.spyOn(Animated, 'spring');
    const setValue = jest.spyOn(Animated.Value.prototype, 'setValue');

    await renderSheet();
    expect(screen.queryByText('Body')).toBeNull();

    await act(async () => {
      jest.advanceTimersByTime(1000);
    });

    expect(screen.getByText('Body')).toBeTruthy();
    expect(setValue).toHaveBeenCalledWith(1);
    expect(spring).not.toHaveBeenCalled();
  });

  it('springs open from hidden once the platform allows motion', async () => {
    mockPlatform(false);
    const start = jest.fn();
    let valueAtStart = -1;
    jest.spyOn(Animated, 'spring').mockImplementation(((value: Animated.Value) => {
      valueAtStart = readValue(value);
      return { start, stop: jest.fn() } as unknown as ReturnType<typeof Animated.spring>;
    }) as typeof Animated.spring);
    const setValue = jest.spyOn(Animated.Value.prototype, 'setValue');

    await renderSheet();

    await waitFor(() => {
      expect(start).toHaveBeenCalled();
    });
    expect(valueAtStart).toBe(0);
    expect(setValue).not.toHaveBeenCalledWith(1);
    expect(screen.getByText('Body')).toBeTruthy();
  });

  it('snaps open when reduced motion is requested', async () => {
    mockPlatform(true);
    const spring = jest.spyOn(Animated, 'spring');
    const setValue = jest.spyOn(Animated.Value.prototype, 'setValue');

    await renderSheet();

    await waitFor(() => {
      expect(setValue).toHaveBeenCalledWith(1);
    });
    expect(spring).not.toHaveBeenCalled();
  });
});
