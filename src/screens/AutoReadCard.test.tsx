/**
 * Covers the auto-read card's first read against the real repair.
 *
 * Only the keystore, Android's permission API and the native stash are faked,
 * so a grant revoked behind the card's back runs the same store decision,
 * permission re-read and close as the background path.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import * as SecureStore from 'expo-secure-store';
import type * as ReactModule from 'react';

import { checkReceiveSms, requestReceiveSms } from '../lib/otpAutoReadPermission';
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

/**
 * Seeds a paired device whose switches allow holding and whose grant is held.
 * @param autoRead - The stored auto-read setting, or undefined for none.
 * @returns The record the secure-store mock reads from and writes to.
 */
function wirePairedStore(autoRead?: string): Record<string, string> {
  const store = wireSecureStore();
  if (autoRead !== undefined) store[KEY] = autoRead;
  store['otp.autoSubmit.v1'] = 'true';
  store['otp.channel.v1'] = JSON.stringify({ connectionId: 'pair-1', channel: 'app' });
  store['importer.connection.v2'] = JSON.stringify({
    connectionId: 'pair-1',
    baseUrl: 'https://importer.example',
    accessToken: 'access',
    refreshToken: 'refresh',
    expiresAt: 0,
  });
  jest.mocked(checkReceiveSms).mockResolvedValue(true);
  jest.mocked(stash.clear).mockResolvedValue(undefined);
  return store;
}

/**
 * Stands in for a binary built before the pairing-aware receiver, which
 * rejects the pairing argument whenever it is asked to hold.
 * @param enabled - Whether holding was asked for.
 */
function refusePairedEnable(enabled: boolean): void {
  if (enabled) throw new Error('Received 2 arguments, but 1 was expected');
}

/**
 * Reads whether the auto-read switch shows on.
 * @returns The switch's checked state.
 */
function switchShowsOn(): unknown {
  return screen.getByRole('switch', { name: /Read codes from messages/ }).props.accessibilityState
    .checked;
}

beforeEach(() => {
  // resetAllMocks would also wipe the React Native preset's native mocks, so
  // only the fakes this file programs are reset, and no test inherits another's.
  jest.clearAllMocks();
  for (const fake of [
    SecureStore.getItemAsync,
    SecureStore.setItemAsync,
    checkReceiveSms,
    requestReceiveSms,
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

it('leaves the switch off and says so when the receiver cannot take the enable', async () => {
  // A binary built before the pairing-aware receiver rejects the pairing, so
  // the stash source forces holding off and the gate reports nothing written.
  // A switch showing on would claim codes are read while none are held.
  const store = wirePairedStore();
  jest.mocked(requestReceiveSms).mockResolvedValue('granted');
  jest.mocked(stash.setEnabled).mockImplementation(refusePairedEnable);
  await render(
    <ThemeProvider>
      <AutoReadCard />
    </ThemeProvider>,
  );
  const row = screen.getByRole('switch', { name: /Read codes from messages/ });

  await fireEvent.press(row);

  await waitFor(() => {
    expect(jest.mocked(stash.setEnabled).mock.calls).toEqual([
      [true, 'pair-1'],
      [false, ''],
      [false, ''],
    ]);
  });
  await waitFor(() => {
    expect(screen.getByText(/Could not turn on reading codes/)).toBeTruthy();
  });
  expect(switchShowsOn()).toBe(false);
  // The window reader and the capture mode both read the stored setting, so
  // leaving it on would keep reading codes behind a switch that shows off.
  expect(store['otp.autoRead.v1']).toBe('false');
});

it('withdraws an opt-in from before the upgrade that the receiver cannot take', async () => {
  // Left stored on, the window reader and the capture mode would keep reading
  // codes while the switch, which follows the failed gate, shows off.
  const store = wirePairedStore('true');
  jest.mocked(stash.setEnabled).mockImplementation(refusePairedEnable);

  await render(
    <ThemeProvider>
      <AutoReadCard />
    </ThemeProvider>,
  );

  await waitFor(() => {
    expect(store[KEY]).toBe('false');
  });
  await waitFor(() => {
    expect(screen.getByText(/Could not turn on reading codes/)).toBeTruthy();
  });
  expect(switchShowsOn()).toBe(false);
  expect(stash.clear).toHaveBeenCalled();
});

it('leaves an enable tapped while the first read waited to its own outcome', async () => {
  // The tap's enable lands; the first read's gate, run after it, fails. The
  // first read's answer predates the tap, so it must not store the tap's
  // setting off underneath a switch the tap settled on.
  const store = wirePairedStore();
  const grant: { release: (granted: boolean) => void } = { release: () => undefined };
  jest.mocked(checkReceiveSms).mockReturnValueOnce(
    new Promise((resolve) => {
      grant.release = resolve;
    }),
  );
  jest.mocked(requestReceiveSms).mockResolvedValue('granted');
  let enables = 0;
  jest.mocked(stash.setEnabled).mockImplementation((enabled) => {
    if (enabled && ++enables > 1) refusePairedEnable(enabled);
  });
  await render(
    <ThemeProvider>
      <AutoReadCard />
    </ThemeProvider>,
  );
  await fireEvent.press(screen.getByRole('switch', { name: /Read codes from messages/ }));
  await waitFor(() => {
    expect(switchShowsOn()).toBe(true);
  });

  grant.release(true);

  await waitFor(() => {
    expect(enables).toBe(2);
  });
  expect(store[KEY]).toBe('true');
  expect(switchShowsOn()).toBe(true);
});

it('leaves the opt-in to the next card once this one has gone', async () => {
  // A card that has gone cannot see a tap on its successor, so its late
  // answer could store off a setting that successor has just switched on.
  const store = wirePairedStore('true');
  const grant: { release: (granted: boolean) => void } = { release: () => undefined };
  jest.mocked(checkReceiveSms).mockReturnValueOnce(
    new Promise((resolve) => {
      grant.release = resolve;
    }),
  );
  jest.mocked(stash.setEnabled).mockImplementation(refusePairedEnable);
  const card = await render(
    <ThemeProvider>
      <AutoReadCard />
    </ThemeProvider>,
  );
  await card.unmount();

  grant.release(true);

  await waitFor(() => {
    expect(stash.setEnabled).toHaveBeenCalledWith(false, '');
  });
  expect(store[KEY]).toBe('true');
});

it('keeps the switch on with the save error when the opt-in cannot be stored off', async () => {
  // Capture is closed either way, but a setting still stored on lets the
  // window reader open again, so showing off would hide a receiver that reads.
  const store = wirePairedStore('true');
  jest.mocked(stash.setEnabled).mockImplementation(refusePairedEnable);
  jest.mocked(SecureStore.setItemAsync).mockRejectedValue(new Error('keystore locked'));

  await render(
    <ThemeProvider>
      <AutoReadCard />
    </ThemeProvider>,
  );

  await waitFor(() => {
    expect(screen.getByText('Could not save the auto-read setting.')).toBeTruthy();
  });
  expect(switchShowsOn()).toBe(true);
  expect(store[KEY]).toBe('true');
  expect(stash.setEnabled).toHaveBeenLastCalledWith(false, '');
});
