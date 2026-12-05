/**
 * Proves the auto-read preference is safe by default and safe when broken.
 *
 * This boolean decides whether the app will read incoming messages at all, so
 * the only acceptable failure direction is off. Each test pins that direction
 * for a different kind of breakage.
 */
import * as SecureStore from 'expo-secure-store';

import { loadOtpAutoRead, revokeOtpAutoRead, saveOtpAutoRead } from './otpAutoReadStore';

jest.mock('expo-secure-store');

const mocked = SecureStore as jest.Mocked<typeof SecureStore>;

const KEY = 'otp.autoRead.v1';

/**
 * Backs the secure-store mock with a plain record for the current test.
 * @returns The record the mock reads from and writes to.
 */
function wireSecureStore(): Record<string, string> {
  const store: Record<string, string> = {};
  mocked.setItemAsync.mockImplementation((key: string, value: string) => {
    store[key] = value;
    return Promise.resolve();
  });
  mocked.getItemAsync.mockImplementation((key: string) => Promise.resolve(store[key] ?? null));
  return store;
}

/**
 * Waits for the event loop's next turn, past every queued promise callback.
 * @returns A promise resolving on that turn.
 */
function nextTurn(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(() => {
      resolve();
    });
  });
}

beforeEach(() => {
  jest.resetAllMocks();
});

describe('loadOtpAutoRead', () => {
  it('is off on a fresh install, so no message is read without a choice', async () => {
    wireSecureStore();

    await expect(loadOtpAutoRead()).resolves.toBe(false);
  });

  it('is on once the user has enabled it', async () => {
    wireSecureStore();
    await saveOtpAutoRead(true);

    await expect(loadOtpAutoRead()).resolves.toBe(true);
  });

  it('is off again once the user has disabled it', async () => {
    wireSecureStore();
    await saveOtpAutoRead(true);
    await saveOtpAutoRead(false);

    await expect(loadOtpAutoRead()).resolves.toBe(false);
  });

  it('treats a value it does not recognise as off', async () => {
    const store = wireSecureStore();
    store[KEY] = 'yes';

    await expect(loadOtpAutoRead()).resolves.toBe(false);
  });

  it('reads as off when the keystore cannot be opened', async () => {
    mocked.getItemAsync.mockRejectedValue(new Error('keystore locked'));

    await expect(loadOtpAutoRead()).resolves.toBe(false);
  });
});

describe('saveOtpAutoRead', () => {
  it('surfaces a failed write instead of silently dropping it', async () => {
    mocked.setItemAsync.mockRejectedValue(new Error('keystore locked'));

    await expect(saveOtpAutoRead(true)).rejects.toThrow('keystore locked');
  });
});

describe('revokeOtpAutoRead', () => {
  let close: jest.Mock<Promise<void>, []>;

  beforeEach(() => {
    close = jest.fn(() => Promise.resolve());
  });

  it('stores an enabled setting off while the grant is still withdrawn', async () => {
    const store = wireSecureStore();
    store[KEY] = 'true';

    await expect(revokeOtpAutoRead(() => Promise.resolve(true), close)).resolves.toBe(true);
    expect(store[KEY]).toBe('false');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('closes capture inside its turn, before a switch queued behind it is written', async () => {
    // Closing after the turn would let an enable queued behind the repair sync
    // first, and the close would then switch the receiver off under it.
    const store = wireSecureStore();
    store[KEY] = 'true';
    let closed: () => void = () => undefined;
    close.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        closed = resolve;
      }),
    );
    const revoke = revokeOtpAutoRead(() => Promise.resolve(true), close);
    await nextTurn();
    const enable = saveOtpAutoRead(true);
    await nextTurn();

    expect(store[KEY]).toBe('false');
    closed();
    await Promise.all([revoke, enable]);
    expect(store[KEY]).toBe('true');
  });

  it('writes nothing, and asks nothing, when the setting is already off', async () => {
    // A user who never turned auto-read on has nothing to repair, and every
    // drain would otherwise rewrite the keystore for them.
    wireSecureStore();
    const stillRevoked = jest.fn(() => Promise.resolve(true));

    await expect(revokeOtpAutoRead(stillRevoked, close)).resolves.toBe(false);
    expect(stillRevoked).not.toHaveBeenCalled();
    expect(mocked.setItemAsync).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  });

  it('writes nothing once the grant is back', async () => {
    const store = wireSecureStore();
    store[KEY] = 'true';

    await expect(revokeOtpAutoRead(() => Promise.resolve(false), close)).resolves.toBe(false);
    expect(store[KEY]).toBe('true');
    expect(close).not.toHaveBeenCalled();
  });

  it('holds the switch turn while it decides, so a fresh enable lands after it', async () => {
    // The user restores the grant and turns auto-read on while a drain that
    // read the old refusal is still asking. Deciding outside the turn would let
    // that stale answer overwrite the enable.
    const store = wireSecureStore();
    store[KEY] = 'true';
    let answer: (still: boolean) => void = () => undefined;
    const revoke = revokeOtpAutoRead(
      () =>
        new Promise<boolean>((resolve) => {
          answer = resolve;
        }),
      close,
    );
    await nextTurn();
    const enable = saveOtpAutoRead(true);
    await nextTurn();
    answer(true);
    await Promise.all([revoke, enable]);

    expect(store[KEY]).toBe('true');
  });

  it.each([
    ['read', mocked.getItemAsync],
    ['written', mocked.setItemAsync],
  ] as const)(
    'closes capture in its turn when the setting cannot be %s',
    async (_step, failing) => {
      // It cannot tell whether the setting is still on, so capture closes anyway.
      const store = wireSecureStore();
      store[KEY] = 'true';
      failing.mockRejectedValueOnce(new Error('keystore locked'));

      await expect(revokeOtpAutoRead(() => Promise.resolve(true), close)).resolves.toBe(true);
      expect(close).toHaveBeenCalledTimes(1);
    },
  );
});
