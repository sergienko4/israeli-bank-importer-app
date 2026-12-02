/**
 * Renders the real {@link Sheet} through the prompt, so the title a user sees is
 * proven by the component itself rather than by a mock that prints whatever prop
 * it is given.
 */
import { render, screen } from '@testing-library/react-native';
import type * as ReactModule from 'react';

import { submitOtp } from '../api/importerClient';
import { useAuth } from '../auth/AuthContext';
import { loadOtpAutoSubmit } from '../lib/otpAutoSubmitStore';
import { useOtpCapture } from '../lib/useOtpCapture';
import { ThemeProvider } from '../theme/ThemeContext';
import { OtpPrompt } from './OtpPrompt';

// The real Sheet mounts a Modal; even with the spring collapsed by reduced
// motion, its cold module graph dominates the cost. Cold, coverage-instrumented
// full-suite runs measured 7.98-8.73 s locally, and the pre-fix CI failure was
// 5.56 s. This file keeps a wider budget than the 5 s default instead of
// splitting the test that the title finding requires.
jest.setTimeout(30_000);

jest.mock('../api/importerClient', () => ({ submitOtp: jest.fn() }));
jest.mock('../auth/AuthContext', () => ({ useAuth: jest.fn() }));
jest.mock('../lib/otpAutoSubmitStore', () => ({ loadOtpAutoSubmit: jest.fn() }));
jest.mock('../lib/useOtpCapture', () => ({ useOtpCapture: jest.fn() }));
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

beforeEach(() => {
  jest.mocked(useAuth).mockReturnValue({
    connection: { baseUrl: 'https://host:8080', token: 'tok' },
  } as ReturnType<typeof useAuth>);
  jest.mocked(loadOtpAutoSubmit).mockResolvedValue(false);
  jest.mocked(useOtpCapture).mockReset();
  jest.mocked(submitOtp).mockResolvedValue({ ok: true });
});

it('shows the bank name in the real sheet title', async () => {
  await render(
    <ThemeProvider>
      <OtpPrompt
        request={{
          id: 'real-sheet',
          bankId: 'onezero',
          createdAt: 1,
          deadline: Date.now() + 60_000,
        }}
        pairing={1}
        visible
        onSubmitted={jest.fn()}
        onDismiss={jest.fn()}
      />
    </ThemeProvider>,
  );

  expect(screen.getByText('Enter the code for OneZero')).toBeTruthy();
});
