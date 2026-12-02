/**
 * Renderer tests for the connect screen: a failed attempt reports its error,
 * and editing the address clears it so a stale failure never sits under a
 * corrected address.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type * as ReactModule from 'react';

import type { AuthState } from '../auth/AuthContext';
import { useAuth } from '../auth/AuthContext';
import { ThemeProvider } from '../theme/ThemeContext';
import { ConnectScreen } from './ConnectScreen';

// Cold, coverage-instrumented full-suite runs measured 5.70-6.15 s for this
// test, above Jest's 5 s default. The wider budget covers the machine-bound
// cold cost while the rest of the suite keeps the default.
jest.setTimeout(15_000);

jest.mock('../auth/AuthContext', () => ({ useAuth: jest.fn() }));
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
    KeyboardAvoidingView: Wrapper,
    KeyboardAwareScrollView: Wrapper,
    KeyboardStickyView: Wrapper,
  };
});

const mockUseAuth = jest.mocked(useAuth);

/**
 * Builds the auth state the screen reads.
 * @param connect - The sign-in action.
 * @returns The state.
 */
function authState(connect: AuthState['connect']): AuthState {
  return {
    status: 'disconnected',
    connection: null,
    pairing: 0,
    sessionExpired: false,
    endedReason: null,
    connect,
    reauthenticate: jest.fn(),
    disconnect: jest.fn(),
  };
}

describe('ConnectScreen', () => {
  it('clears a failed attempt when the address changes', async () => {
    const connect = jest.fn().mockRejectedValue(new Error('Could not connect.'));
    mockUseAuth.mockReturnValue(authState(connect));
    await render(
      <ThemeProvider>
        <ConnectScreen />
      </ThemeProvider>,
    );

    const field = screen.getByLabelText('Importer URL');
    await fireEvent.changeText(field, 'https://importer.local');
    const signIn = screen.getByRole('button', { name: 'Sign in' });
    await waitFor(() => {
      expect(signIn.props.accessibilityState.disabled).toBe(false);
    });
    await fireEvent.press(signIn);
    expect(connect).toHaveBeenCalledWith('https://importer.local');
    await waitFor(() => {
      expect(screen.getByText('Could not connect.')).toBeTruthy();
    });

    await fireEvent.changeText(field, 'https://importer.local:8443');
    await waitFor(() => {
      expect(screen.queryByText('Could not connect.')).toBeNull();
    });
  });
});
