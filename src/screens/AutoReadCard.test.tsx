/**
 * Covers the auto-read card's first read against the real repair.
 *
 * Only the keystore, Android's permission API and the native stash are faked,
 * so a grant revoked behind the card's back runs the same store decision,
 * permission re-read and close as the background path.
 */
import { render, screen, waitFor } from '@testing-library/react-native';
import * as SecureStore from 'expo-secure-store';
import type * as ReactModule from 'react';

import { checkReceiveSms } from '../lib/otpAutoReadPermission';
import { stash } from '../lib/otpStashSource';
import { ThemeProvider } from '../theme/ThemeContext';
import { AutoReadCard } from './AutoReadCard';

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
jest.mock('expo-secure-store');
jest.mock('../lib/otpAutoReadPermission', () => ({
  isAutoReadBuild: () => true,
  checkReceiveSms: jest.fn(),
  requestReceiveSms: jest.fn(),
}));
jest.mock('../lib/otpStashSource', () => ({ stash: { setEnabled: jest.fn(), clear: jest.fn() } }));

const KEY = 'otp.autoRead.v1';

/**
 * Backs the secure-store mock with a plain record for the current test.
 * @returns The record the mock reads from and writes to.
 */
function wireSecureStore(): Record<string, string> {
  const store: Record<string, string> = {};
  jest.mocked(SecureStore.setItemAsync).mockImplementation((key, value) => {
    store[key] = value;
    return Promise.resolve();
  });
  jest
    .mocked(SecureStore.getItemAsync)
    .mockImplementation((key) => Promise.resolve(store[key] ?? null));
  return store;
}

beforeEach(() => {
  // resetAllMocks would also wipe the React Native preset's native mocks, so
  // only the fakes this file programs are reset, and no test inherits another's.
  jest.clearAllMocks();
  for (const fake of [
    SecureStore.getItemAsync,
    SecureStore.setItemAsync,
    checkReceiveSms,
    stash.setEnabled,
    stash.clear,
  ]) {
    jest.mocked(fake).mockReset();
  }
});

it('repairs a grant revoked behind its back through the shared repair', async () => {
  const store = wireSecureStore();
  store[KEY] = 'true';
  jest.mocked(checkReceiveSms).mockResolvedValue(false);
  jest.mocked(stash.clear).mockResolvedValue(undefined);

  await render(
    <ThemeProvider>
      <AutoReadCard />
    </ThemeProvider>,
  );

  await waitFor(() => {
    expect(jest.mocked(stash.setEnabled).mock.calls).toEqual([[false, '']]);
  });
  expect(store[KEY]).toBe('false');
  expect(stash.clear).toHaveBeenCalledTimes(1);
  expect(
    screen.getByRole('switch', { name: /Read codes from messages/ }).props.accessibilityState
      .checked,
  ).toBe(false);
});

it('repairs a refused grant even when the setting cannot be read', async () => {
  // A locked keystore reads the setting as off. That must not leave an open
  // flag and held messages behind a refusal Android has already given.
  jest.mocked(SecureStore.getItemAsync).mockRejectedValue(new Error('keystore locked'));
  jest.mocked(checkReceiveSms).mockResolvedValue(false);
  jest.mocked(stash.clear).mockResolvedValue(undefined);

  await render(
    <ThemeProvider>
      <AutoReadCard />
    </ThemeProvider>,
  );

  await waitFor(() => {
    expect(jest.mocked(stash.setEnabled).mock.calls).toEqual([[false, '']]);
  });
  expect(stash.clear).toHaveBeenCalledTimes(1);
  expect(
    screen.getByRole('switch', { name: /Read codes from messages/ }).props.accessibilityState
      .checked,
  ).toBe(false);
});
