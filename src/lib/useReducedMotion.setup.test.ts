/**
 * Guards the global reduced-motion mock in `jest.setup.ts`: renderer suites
 * must see the reduced answer even when the platform reports otherwise. Without
 * this, a broken mock path would pass silently because the hook's conservative
 * first answer is also reduced.
 */
import { act, renderHook } from '@testing-library/react-native';
import { AccessibilityInfo } from 'react-native';

import { useReducedMotion } from './useReducedMotion';

describe('global reduced-motion mock', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('forces the reduced answer for renderer suites', async () => {
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);
    jest.spyOn(AccessibilityInfo, 'addEventListener').mockReturnValue({
      remove: jest.fn(),
    } as unknown as ReturnType<typeof AccessibilityInfo.addEventListener>);

    const { result } = await renderHook(() => useReducedMotion());
    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current).toBe(true);
  });
});
