/**
 * Proves the cached OTP channel is safe by default and safe when broken.
 *
 * This cache is what lets the SMS receiver know the importer still collects
 * codes in this app. A device that cannot answer that question has no business
 * keeping bank messages, so every failure has to read as "not the app channel",
 * and an answer given for one pairing must never be read for another.
 */
import * as SecureStore from 'expo-secure-store';

import { changePairing } from '../auth/pairingGeneration';
import { writeSwitch } from './otpCaptureSwitch';
import {
  clearOtpChannel,
  loadOtpChannelIsApp,
  markOtpChannelStale,
  saveOtpChannel,
  StaleChannelOwnerError,
} from './otpChannelStore';

jest.mock('expo-secure-store');

const mocked = SecureStore as jest.Mocked<typeof SecureStore>;

const KEY = 'otp.channel.v1';
const CONNECTION_KEY = 'importer.connection.v2';
const CONN = 'pair-1';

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
  mocked.deleteItemAsync.mockImplementation((key: string) => {
    delete store[key];
    return Promise.resolve();
  });
  return store;
}

/**
 * Stores the pairing the cache is meant to belong to.
 * @param store - The backing record.
 * @param connectionId - The pairing id to store.
 */
function pair(store: Record<string, string>, connectionId: string): void {
  store[CONNECTION_KEY] = JSON.stringify({
    connectionId,
    baseUrl: 'https://importer.local',
    accessToken: 'a',
    refreshToken: 'r',
    expiresAt: 0,
  });
}

/**
 * Stores a channel answer the way the store writes it.
 * @param store - The backing record.
 * @param connectionId - The pairing that confirmed it.
 * @param channel - The channel it confirmed.
 */
function cache(store: Record<string, string>, connectionId: string, channel: string): void {
  store[KEY] = JSON.stringify({ connectionId, channel });
}

/**
 * Publishes "app" for the current pairing through a write that succeeds.
 *
 * The stale mark lives in this module, not in the mocks, so an earlier test
 * can leave it set. A successful write clears it, so a test that relies on the
 * mark to close the read path first proves the path was open.
 * @param store - The backing record.
 */
async function publishApp(store: Record<string, string>): Promise<void> {
  pair(store, CONN);
  await saveOtpChannel({ channel: 'app', connectionId: CONN });
  await expect(loadOtpChannelIsApp()).resolves.toBe(true);
}

beforeEach(() => {
  jest.resetAllMocks();
});

describe('loadOtpChannelIsApp', () => {
  it('is false before the importer has ever been asked', async () => {
    const store = wireSecureStore();
    pair(store, CONN);

    await expect(loadOtpChannelIsApp()).resolves.toBe(false);
  });

  it('is true once the importer reported the app channel', async () => {
    const store = wireSecureStore();
    pair(store, CONN);
    await saveOtpChannel({ channel: 'app', connectionId: CONN });

    await expect(loadOtpChannelIsApp()).resolves.toBe(true);
  });

  it('is false once the user moves collection to Telegram', async () => {
    const store = wireSecureStore();
    pair(store, CONN);
    await saveOtpChannel({ channel: 'app', connectionId: CONN });
    await saveOtpChannel({ channel: 'telegram', connectionId: CONN });

    await expect(loadOtpChannelIsApp()).resolves.toBe(false);
  });

  it('refuses an answer a different pairing confirmed', async () => {
    // Another pairing is already stored while the cache still holds the old
    // importer's answer, as a sign-in leaves it until the cache is replaced.
    const store = wireSecureStore();
    pair(store, 'pair-2');
    cache(store, CONN, 'app');

    await expect(loadOtpChannelIsApp()).resolves.toBe(false);
  });

  it('refuses an answer read while a sign-in replaced the pairing', async () => {
    // The connection is read under the old pairing; the sign-in numbers its
    // change and stores the new one before the cache read returns.
    const store = wireSecureStore();
    await publishApp(store);
    mocked.getItemAsync.mockImplementation((key: string) => {
      if (key === KEY) {
        changePairing();
        pair(store, 'pair-2');
      }
      return Promise.resolve(store[key] ?? null);
    });

    await expect(loadOtpChannelIsApp()).resolves.toBe(false);
  });

  it('refuses an entry written before answers were bound to a pairing', async () => {
    const store = wireSecureStore();
    pair(store, CONN);
    store[KEY] = 'app';

    await expect(loadOtpChannelIsApp()).resolves.toBe(false);
  });

  it('is false when the device is not paired at all', async () => {
    const store = wireSecureStore();
    cache(store, CONN, 'app');

    await expect(loadOtpChannelIsApp()).resolves.toBe(false);
  });

  it('treats a value it does not recognise as another channel', async () => {
    const store = wireSecureStore();
    pair(store, CONN);
    cache(store, CONN, 'App');

    await expect(loadOtpChannelIsApp()).resolves.toBe(false);
  });

  it('reads as false when the keystore cannot be opened', async () => {
    mocked.getItemAsync.mockRejectedValue(new Error('keystore locked'));

    await expect(loadOtpChannelIsApp()).resolves.toBe(false);
  });

  it('refuses a value it was already reading when the cache was marked stale', async () => {
    const store = wireSecureStore();
    await publishApp(store);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered: () => void = () => undefined;
    const reading = new Promise<void>((resolve) => {
      entered = resolve;
    });
    mocked.getItemAsync.mockImplementation(async (key: string) => {
      if (key === KEY) {
        entered();
        await held;
      }
      return store[key] ?? null;
    });

    const read = loadOtpChannelIsApp();
    // Marked while the cache key itself is being read, so only a check after
    // that read can catch it.
    await reading;
    markOtpChannelStale();
    release();

    await expect(read).resolves.toBe(false);
    await clearOtpChannel();
  });
});

describe('saveOtpChannel', () => {
  it('surfaces a failed write instead of silently dropping it', async () => {
    mocked.setItemAsync.mockRejectedValue(new Error('keystore locked'));

    await expect(saveOtpChannel({ channel: 'app', connectionId: CONN })).rejects.toThrow(
      'keystore locked',
    );
  });

  it('closes the read path before a failed write releases the queue', async () => {
    // The caller marks the cache stale too, but only after the switch queue is
    // released. A background send waiting behind this write would otherwise
    // read the old value and still post. The delete fails too, so only the
    // in-memory mark stands between the read and the old value.
    await publishApp(wireSecureStore());
    mocked.setItemAsync.mockRejectedValueOnce(new Error('keystore locked'));
    mocked.deleteItemAsync.mockRejectedValueOnce(new Error('keystore locked'));

    const saving = saveOtpChannel({ channel: 'telegram', connectionId: CONN });
    let queuedRead: boolean | undefined;
    const queued = writeSwitch(async () => {
      queuedRead = await loadOtpChannelIsApp();
    });

    await expect(saving).rejects.toThrow('keystore locked');
    await queued;
    expect(queuedRead).toBe(false);
    await clearOtpChannel();
  });

  it('drops the old value after a failed write, so a restart cannot read it', async () => {
    // The stale mark lives in memory and ends with the process; the stored
    // value would otherwise answer the next process's first read.
    const store = wireSecureStore();
    await publishApp(store);
    mocked.setItemAsync.mockRejectedValueOnce(new Error('keystore locked'));

    await expect(saveOtpChannel({ channel: 'telegram', connectionId: CONN })).rejects.toThrow(
      'keystore locked',
    );

    expect(store[KEY]).toBeUndefined();
    await clearOtpChannel();
  });

  it('revalidates the owner after waiting in the capture-switch queue', async () => {
    const store = wireSecureStore();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const blocker = writeSwitch(async () => {
      await held;
    });

    let owned = true;
    const confirmed = jest.fn();
    const write = saveOtpChannel({ channel: 'app', connectionId: CONN }, () => owned, confirmed);
    owned = false;
    release();

    await blocker;
    await expect(write).rejects.toBeInstanceOf(StaleChannelOwnerError);
    expect(confirmed).not.toHaveBeenCalled();
    expect(mocked.setItemAsync).not.toHaveBeenCalled();
    expect(store).toEqual({});
  });

  it('rejects when the owner changed before the queued write', async () => {
    wireSecureStore();

    await expect(
      saveOtpChannel({ channel: 'app', connectionId: CONN }, () => false),
    ).rejects.toBeInstanceOf(StaleChannelOwnerError);
    expect(mocked.setItemAsync).not.toHaveBeenCalled();
  });

  it('refuses to publish an answer it cannot attribute to a pairing', async () => {
    wireSecureStore();

    await expect(saveOtpChannel({ channel: 'app', connectionId: '' })).rejects.toBeInstanceOf(
      StaleChannelOwnerError,
    );
    expect(mocked.setItemAsync).not.toHaveBeenCalled();
  });

  it('confirms the importer answer before writing it', async () => {
    wireSecureStore();
    const confirmed = jest.fn();

    await saveOtpChannel({ channel: 'app', connectionId: CONN }, () => true, confirmed);

    expect(confirmed).toHaveBeenCalledTimes(1);
    expect(confirmed.mock.invocationCallOrder[0]).toBeLessThan(
      mocked.setItemAsync.mock.invocationCallOrder[0] ?? Number.MAX_SAFE_INTEGER,
    );
  });
});

describe('markOtpChannelStale', () => {
  it('refuses to read app from a key whose delete failed', async () => {
    const store = wireSecureStore();
    pair(store, CONN);
    cache(store, CONN, 'app');
    markOtpChannelStale();

    await expect(loadOtpChannelIsApp()).resolves.toBe(false);
    await saveOtpChannel({ channel: 'app', connectionId: CONN });
  });

  it('publishes app again once the new importer confirms it', async () => {
    const store = wireSecureStore();
    pair(store, CONN);
    cache(store, CONN, 'app');
    markOtpChannelStale();

    await saveOtpChannel({ channel: 'app', connectionId: CONN });

    await expect(loadOtpChannelIsApp()).resolves.toBe(true);
  });

  it('clears the mark when the delete succeeds', async () => {
    const store = wireSecureStore();
    pair(store, CONN);
    cache(store, CONN, 'app');
    markOtpChannelStale();

    await clearOtpChannel();
    expect(store[KEY]).toBeUndefined();
    // The key is gone, so a later value written here is a fresh publication.
    cache(store, CONN, 'app');

    await expect(loadOtpChannelIsApp()).resolves.toBe(true);
  });

  it('closes the read path before a failed delete releases the queue', async () => {
    // A read queued behind the clear runs as soon as its turn ends, before the
    // caller's own catch can mark the cache stale.
    await publishApp(wireSecureStore());
    mocked.deleteItemAsync.mockRejectedValueOnce(new Error('keystore locked'));

    const clearing = clearOtpChannel();
    let queuedRead: boolean | undefined;
    const queued = writeSwitch(async () => {
      queuedRead = await loadOtpChannelIsApp();
    });

    await expect(clearing).rejects.toThrow('keystore locked');
    await queued;
    expect(queuedRead).toBe(false);
    await clearOtpChannel();
  });
});

describe('clearOtpChannel', () => {
  it('removes the cache only in its own switch turn', async () => {
    // A channel save that already passed its owner check must not publish the
    // old pairing's answer after the clear, so the delete waits behind it.
    const store = wireSecureStore();
    await publishApp(store);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const blocker = writeSwitch(async () => {
      await held;
    });

    const clearing = clearOtpChannel();
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(mocked.deleteItemAsync).not.toHaveBeenCalled();

    release();
    await blocker;
    await clearing;
    expect(mocked.deleteItemAsync).toHaveBeenCalledWith(KEY);
    expect(store[KEY]).toBeUndefined();
  });
});
