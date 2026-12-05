/**
 * Covers what each capture switch tells the receiver flag when it moves.
 *
 * Turning a switch off empties the stash. The close is forced rather than read
 * back from the stores, so switching straight back on cannot overtake it and
 * keep messages held from before the opt-out.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type * as ReactModule from 'react';

import { checkReceiveSms, requestReceiveSms } from '../lib/otpAutoReadPermission';
import { loadOtpAutoRead, saveOtpAutoRead } from '../lib/otpAutoReadStore';
import { loadOtpAutoSubmit } from '../lib/otpAutoSubmitStore';
import { applyStashGate, revokeCapture } from '../lib/otpStashGate';
import { ThemeProvider } from '../theme/ThemeContext';
import { OtpSettingsScreen } from './OtpSettingsScreen';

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
jest.mock('../auth/AuthContext', () => ({ useAuth: () => ({ connection: null }) }));
jest.mock('./otpSettingsData', () => ({
  useOtpChannel: () => ({
    channel: 'app',
    loading: false,
    error: null,
    warning: null,
    setChannel: jest.fn(),
    reload: jest.fn(),
  }),
}));
jest.mock('./otpSettingsSave', () => ({
  useChannelSave: () => ({ saving: false, saveError: null, choose: jest.fn() }),
}));
jest.mock('../lib/otpAutoReadPermission', () => ({
  isAutoReadBuild: () => true,
  checkReceiveSms: jest.fn(),
  requestReceiveSms: jest.fn(),
}));
jest.mock('../lib/otpAutoReadStore', () => ({
  loadOtpAutoRead: jest.fn(),
  saveOtpAutoRead: jest.fn(),
}));
jest.mock('../lib/otpAutoSubmitStore', () => ({
  loadOtpAutoSubmit: jest.fn(),
  saveOtpAutoSubmit: jest.fn(),
}));
jest.mock('../lib/otpStashGate', () => ({ applyStashGate: jest.fn(), revokeCapture: jest.fn() }));

const mockedGate = jest.mocked(applyStashGate);

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(loadOtpAutoRead).mockResolvedValue(true);
  jest.mocked(loadOtpAutoSubmit).mockResolvedValue(true);
  jest.mocked(checkReceiveSms).mockResolvedValue(true);
  jest.mocked(requestReceiveSms).mockResolvedValue('granted');
  mockedGate.mockResolvedValue({ allowed: true, pushed: true });
});

describe('OtpSettingsScreen capture switches', () => {
  it.each(['Submit codes automatically', 'Read codes from messages'])(
    'forces the flag closed when "%s" is turned off, and reads it back when on',
    async (title) => {
      await render(
        <ThemeProvider>
          <OtpSettingsScreen onBack={jest.fn()} />
        </ThemeProvider>,
      );
      const row = screen.getByRole('switch', { name: new RegExp(title) });
      await waitFor(() => {
        expect(row.props.accessibilityState.checked).toBe(true);
      });

      await fireEvent.press(row);
      await waitFor(() => {
        expect(mockedGate).toHaveBeenLastCalledWith(true);
      });
      await fireEvent.press(row);
      await waitFor(() => {
        expect(mockedGate).toHaveBeenLastCalledWith(false);
      });
    },
  );

  it.each(['denied', 'blocked'] as const)(
    'forces the flag closed when the permission is %s on the way on',
    async (outcome) => {
      // A refusal stores the switch off, so the close must not yield either.
      jest.mocked(loadOtpAutoRead).mockResolvedValue(false);
      jest.mocked(requestReceiveSms).mockResolvedValue(outcome);
      await render(
        <ThemeProvider>
          <OtpSettingsScreen onBack={jest.fn()} />
        </ThemeProvider>,
      );
      const row = screen.getByRole('switch', { name: /Read codes from messages/ });
      await waitFor(() => {
        expect(row.props.accessibilityState.checked).toBe(false);
      });

      await fireEvent.press(row);
      await waitFor(() => {
        expect(mockedGate).toHaveBeenLastCalledWith(true);
      });
    },
  );

  it('repairs a grant revoked behind its back through the shared revoke', async () => {
    // The shared revoke decides inside the switch turn, so an enable that lands
    // while the card was reading the grant is not overwritten by its refusal.
    jest.mocked(checkReceiveSms).mockResolvedValue(false);
    await render(
      <ThemeProvider>
        <OtpSettingsScreen onBack={jest.fn()} />
      </ThemeProvider>,
    );

    await waitFor(() => {
      expect(revokeCapture).toHaveBeenCalledTimes(1);
    });
    expect(saveOtpAutoRead).not.toHaveBeenCalled();
    expect(mockedGate).not.toHaveBeenCalled();
    expect(
      screen.getByRole('switch', { name: /Read codes from messages/ }).props.accessibilityState
        .checked,
    ).toBe(false);
  });
});
