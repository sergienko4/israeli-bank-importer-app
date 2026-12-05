/**
 * Covers the settings card's first read against the real shared repair.
 *
 * The card reads the grant as it mounts, and that answer can be stale by the
 * time it lands. Only the keystore, the Android permission API, the native
 * stash and the switch read behind the hold flag are faked here, so the race
 * runs through the same switch turn the background repair uses.
 */
import * as SecureStore from 'expo-secure-store';

import { saveConnection } from '../auth/connectionStore';
import { checkReceiveSms } from './otpAutoReadPermission';
import { loadOtpAutoRead, saveOtpAutoRead } from './otpAutoReadStore';
import { resolveAutoRead } from './otpAutoReadToggle';
import { loadBackgroundCaptureHoldAllowed } from './otpBackgroundGate';
import { applyStashGate, revokeCapture } from './otpStashGate';
import { stash } from './otpStashSource';

jest.mock('./otpBackgroundGate', () => ({
  ...jest.requireActual<Record<string, unknown>>('./otpBackgroundGate'),
  loadBackgroundCaptureHoldAllowed: jest.fn(),
}));
jest.mock('./otpStashSource', () => ({ stash: { setEnabled: jest.fn(), clear: jest.fn() } }));
jest.mock('./otpAutoReadPermission', () => ({
  checkReceiveSms: jest.fn(),
  isAutoReadBuild: () => true,
}));
jest.mock('expo-secure-store');

/** Backs the secure-store mock with a plain record for the current test. */
function wireSecureStore(): void {
  const store: Record<string, string> = {};
  jest.mocked(SecureStore.setItemAsync).mockImplementation((key, value) => {
    store[key] = value;
    return Promise.resolve();
  });
  jest
    .mocked(SecureStore.getItemAsync)
    .mockImplementation((key) => Promise.resolve(store[key] ?? null));
}

beforeEach(async () => {
  jest.resetAllMocks();
  wireSecureStore();
  await saveConnection({
    connectionId: 'pair-1',
    baseUrl: 'https://importer.example',
    accessToken: 'access',
    refreshToken: 'refresh',
    expiresAt: 0,
  });
  await saveOtpAutoRead(true);
  jest.mocked(checkReceiveSms).mockResolvedValue(false);
  jest.mocked(stash.clear).mockResolvedValue(undefined);
});

it('keeps an enable that lands while the settings card is still reading the grant', async () => {
  // The card reads the grant as it mounts. A user who restores the grant and
  // switches auto-read back on before that read answers must keep the enable:
  // the refusal it carries is already stale, so the card follows the device.
  let answer: (granted: boolean) => void = () => undefined;
  const granted = jest
    .fn<Promise<boolean | null>, []>()
    .mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        answer = resolve;
      }),
    )
    .mockImplementation(checkReceiveSms);
  jest.mocked(loadBackgroundCaptureHoldAllowed).mockResolvedValue(true);
  const mounting = resolveAutoRead({
    stored: loadOtpAutoRead,
    granted,
    revoke: revokeCapture,
    applyGate: applyStashGate,
  });
  jest.mocked(checkReceiveSms).mockResolvedValue(true);
  await saveOtpAutoRead(true);
  answer(false);

  await expect(mounting).resolves.toBe(true);
  await expect(loadOtpAutoRead()).resolves.toBe(true);
  expect(stash.clear).not.toHaveBeenCalled();
  expect(jest.mocked(stash.setEnabled).mock.calls).toEqual([[true, 'pair-1']]);
});
