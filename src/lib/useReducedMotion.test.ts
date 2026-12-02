/**
 * Renderer tests for the reduced-motion hook: it starts reduced and unknown
 * until the platform answers or the 1 s read deadline, follows the answer and
 * the change event, and removes its subscription. Opts out of the global test
 * mock so the real hook runs.
 */
import { act, renderHook, waitFor } from '@testing-library/react-native';
import { AccessibilityInfo } from 'react-native';

import { useReducedMotion, useReducedMotionState } from './useReducedMotion';

jest.unmock('./useReducedMotion');

/** The reduce-motion change listener the hook registers. */
type MotionListener = (enabled: boolean) => void;

/**
 * Mocks the platform read and event subscription.
 * @param answer - What the platform reports, or a promise that never settles.
 * @returns The listener the hook registered and the remove spy.
 */
function mockPlatform(answer: boolean | Promise<boolean>): {
  onChange: () => MotionListener | undefined;
  remove: jest.Mock;
} {
  const remove = jest.fn();
  let listener: MotionListener | undefined;
  jest
    .spyOn(AccessibilityInfo, 'isReduceMotionEnabled')
    .mockReturnValue(typeof answer === 'boolean' ? Promise.resolve(answer) : answer);
  const addEventListener = jest.spyOn(AccessibilityInfo, 'addEventListener');
  const implementation = (_event: string, handler: MotionListener): { remove: jest.Mock } => {
    listener = handler;
    return { remove };
  };
  addEventListener.mockImplementation(
    implementation as unknown as typeof AccessibilityInfo.addEventListener,
  );
  return { onChange: () => listener, remove };
}

describe('useReducedMotionState', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('starts reduced and unknown until the platform answers', async () => {
    mockPlatform(new Promise<boolean>(() => undefined));

    const { result } = await renderHook(() => useReducedMotionState());

    expect(result.current).toEqual({ reduced: true, known: false });
  });

  it('falls back to reduced at the read deadline', async () => {
    jest.useFakeTimers();
    mockPlatform(new Promise<boolean>(() => undefined));

    const { result } = await renderHook(() => useReducedMotionState());
    expect(result.current).toEqual({ reduced: true, known: false });

    await act(async () => {
      jest.advanceTimersByTime(999);
    });
    expect(result.current).toEqual({ reduced: true, known: false });

    await act(async () => {
      jest.advanceTimersByTime(1);
    });
    expect(result.current).toEqual({ reduced: true, known: true });
  });

  it('clears the fallback timer on unmount', async () => {
    mockPlatform(new Promise<boolean>(() => undefined));
    const setTimeout = jest.spyOn(globalThis, 'setTimeout');
    const clearTimeout = jest.spyOn(globalThis, 'clearTimeout');

    const { unmount } = await renderHook(() => useReducedMotionState());
    const fallbackIndex = setTimeout.mock.calls.findIndex(([, delay]) => delay === 1000);
    expect(fallbackIndex).toBeGreaterThanOrEqual(0);
    const fallbackHandle = setTimeout.mock.results[fallbackIndex]?.value;

    await unmount();
    expect(clearTimeout).toHaveBeenCalledWith(fallbackHandle);
  });

  it('follows a platform answer of no reduced motion', async () => {
    mockPlatform(false);

    const { result } = await renderHook(() => useReducedMotionState());

    await waitFor(() => {
      expect(result.current).toEqual({ reduced: false, known: true });
    });
  });

  it('settles on reduced when the platform read rejects', async () => {
    mockPlatform(Promise.resolve().then(() => Promise.reject(new Error('unavailable'))));

    const { result } = await renderHook(() => useReducedMotionState());

    await waitFor(() => {
      expect(result.current).toEqual({ reduced: true, known: true });
    });
  });

  it('follows a change event and removes its subscription', async () => {
    const platform = mockPlatform(false);
    const { result, unmount } = await renderHook(() => useReducedMotionState());
    await waitFor(() => {
      expect(result.current.reduced).toBe(false);
    });

    await act(async () => {
      platform.onChange()?.(true);
    });
    expect(result.current).toEqual({ reduced: true, known: true });

    await unmount();
    expect(platform.remove).toHaveBeenCalledTimes(1);
  });

  it('keeps a change event when an older read resolves later', async () => {
    let resolveRead: (value: boolean) => void = () => undefined;
    const read = new Promise<boolean>((resolve) => {
      resolveRead = resolve;
    });
    const platform = mockPlatform(read);
    const { result } = await renderHook(() => useReducedMotionState());

    await act(async () => {
      platform.onChange()?.(false);
    });
    expect(result.current).toEqual({ reduced: false, known: true });

    await act(async () => {
      resolveRead(true);
      await read;
    });
    expect(result.current).toEqual({ reduced: false, known: true });
  });
});

describe('useReducedMotion', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('returns the reduced flag', async () => {
    mockPlatform(false);

    const { result } = await renderHook(() => useReducedMotion());

    await waitFor(() => {
      expect(result.current).toBe(false);
    });
  });
});
