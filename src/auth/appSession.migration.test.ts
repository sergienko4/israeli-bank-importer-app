/**
 * Proves how a pairing stored before connection ids existed is given one.
 *
 * The messages held before the id cannot be attributed to it, and a stored id
 * skips the clear that drops them on every later load. So the id reaches
 * storage only once the stash confirms it is empty, whether a restore or a
 * refresh writes it, and neither signs the user out when it cannot.
 */
import { randomUUID } from 'expo-crypto';

import { refreshTokens } from '../api/appTokens';
import { authenticateBiometric } from '../lib/biometrics';
import { applyStashGate, forgetHeldMessages } from '../lib/otpStashGate';
import { refreshConnection, restoreConnection } from './appSession';
import { type Connection, readConnection, saveConnection } from './connectionStore';
import { currentPairing } from './pairingGeneration';
import { refreshSettled, withRefreshLock } from './refreshLock';
import { processLedger } from './tokenLedger';

jest.mock('../api/appTokens', () => ({
  ...jest.requireActual<Record<string, unknown>>('../api/appTokens'),
  refreshTokens: jest.fn(),
}));
jest.mock('../lib/biometrics', () => ({ authenticateBiometric: jest.fn() }));
jest.mock('expo-crypto', () => ({ randomUUID: jest.fn(() => 'generated-id') }));
jest.mock('../lib/otpStashGate', () => ({
  applyStashGate: jest.fn(() => Promise.resolve({ allowed: true, pushed: true })),
  forgetHeldMessages: jest.fn(),
}));
jest.mock('./connectionStore', () => ({
  clearConnection: jest.fn(),
  readConnection: jest.fn(),
  saveConnection: jest.fn(),
}));

const mockedRefresh = refreshTokens as jest.MockedFunction<typeof refreshTokens>;
const mockedUnlock = authenticateBiometric as jest.MockedFunction<typeof authenticateBiometric>;
const mockedRead = readConnection as jest.MockedFunction<typeof readConnection>;
const mockedSave = saveConnection as jest.MockedFunction<typeof saveConnection>;
const mockedForgetHeld = forgetHeldMessages as jest.MockedFunction<typeof forgetHeldMessages>;

/**
 * Settles once a call has had ample time to finish, so a hang fails fast.
 * @returns A marker that only wins a race against a call that is stuck.
 */
function stalled(): Promise<'stalled'> {
  return new Promise((resolve) => {
    setTimeout(() => {
      resolve('stalled');
    }, 100);
  });
}

const CONNECTION: Connection = {
  connectionId: 'pair-1',
  baseUrl: 'https://importer.example.ts.net',
  accessToken: 'access-1',
  refreshToken: 'refresh-1',
  expiresAt: 2_000_000_000_000,
};

const ROTATED: Connection = {
  connectionId: CONNECTION.connectionId,
  baseUrl: CONNECTION.baseUrl,
  accessToken: 'access-2',
  refreshToken: 'refresh-2',
  expiresAt: 2_000_000_900_000,
};

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(randomUUID).mockReset().mockReturnValue('generated-id');
  processLedger.forget();
  mockedUnlock.mockResolvedValue({ status: 'success' });
  mockedRead.mockResolvedValue({ state: 'paired', connection: CONNECTION });
  mockedSave.mockResolvedValue();
  mockedForgetHeld.mockResolvedValue(true);
  mockedRefresh.mockResolvedValue({
    accessToken: 'access-2',
    refreshToken: 'refresh-2',
    expiresAt: 2_000_000_900_000,
  });
});

describe('restoreConnection for a pairing stored without an id', () => {
  it('gives a legacy pairing an id and drops the stash it cannot attribute', async () => {
    const legacy: Connection = { ...CONNECTION, connectionId: undefined };
    mockedRead.mockResolvedValue({ state: 'paired', connection: legacy });
    await expect(restoreConnection()).resolves.toEqual({
      ...legacy,
      connectionId: 'generated-id',
    });
    expect(mockedSave).toHaveBeenCalledWith({ ...legacy, connectionId: 'generated-id' });
    expect(mockedForgetHeld).toHaveBeenCalledTimes(1);
  });

  it('re-opens holding once the new id is stored', async () => {
    // Startup synced the gate before the mint, when the pairing had no id to
    // hold messages for, so it could only leave holding closed.
    const legacy: Connection = { ...CONNECTION, connectionId: undefined };
    mockedRead.mockResolvedValue({ state: 'paired', connection: legacy });
    const order: string[] = [];
    mockedSave.mockImplementationOnce(async () => {
      await Promise.resolve();
      order.push('saved');
    });
    jest.mocked(applyStashGate).mockImplementationOnce(() => {
      order.push('gate');
      return Promise.resolve({ allowed: true, pushed: true });
    });

    await restoreConnection();

    // Not forced: a forced sync would only close holding again.
    expect(jest.mocked(applyStashGate).mock.calls).toEqual([[]]);
    expect(order).toEqual(['saved', 'gate']);
  });

  it('restores, and frees the refresh lock, without waiting for holding to re-open', async () => {
    // A stalled preference read must not keep the screen loading or hold the
    // lock that renewals and Disconnect's forced close wait on.
    const legacy: Connection = { ...CONNECTION, connectionId: undefined };
    mockedRead.mockResolvedValue({ state: 'paired', connection: legacy });
    let settleGate = (): void => undefined;
    jest.mocked(applyStashGate).mockReturnValueOnce(
      new Promise((resolve) => {
        settleGate = () => {
          resolve({ allowed: false, pushed: false });
        };
      }),
    );

    try {
      await expect(Promise.race([restoreConnection(), stalled()])).resolves.toMatchObject({
        connectionId: 'generated-id',
      });
      await expect(
        Promise.race([withRefreshLock(() => Promise.resolve('free')), stalled()]),
      ).resolves.toBe('free');
    } finally {
      // Free the lock even on failure, so one stall does not hang later tests.
      settleGate();
      await refreshSettled();
    }
  });

  it('drops the unattributed stash before it stores the new id', async () => {
    // Once the id is stored, a later launch skips this step. A process that
    // died between the two writes must not leave those messages behind.
    const legacy: Connection = { ...CONNECTION, connectionId: undefined };
    mockedRead.mockResolvedValue({ state: 'paired', connection: legacy });

    await restoreConnection();

    expect(mockedForgetHeld.mock.invocationCallOrder[0]).toBeLessThan(
      mockedSave.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it('mints one id for two restore calls that start together', async () => {
    const legacy: Connection = { ...CONNECTION, connectionId: undefined };
    mockedRead.mockResolvedValue({ state: 'paired', connection: legacy });
    mockedSave.mockImplementation((next) => {
      mockedRead.mockResolvedValue({ state: 'paired', connection: next });
      return Promise.resolve();
    });

    const [first, second] = await Promise.all([restoreConnection(), restoreConnection()]);

    expect(first?.connectionId).toBe('generated-id');
    expect(second?.connectionId).toBe('generated-id');
    expect(mockedSave).toHaveBeenCalledTimes(1);
    expect(mockedForgetHeld).toHaveBeenCalledTimes(1);
  });

  it('keeps a paired user signed in when the id cannot be saved', async () => {
    const legacy: Connection = { ...CONNECTION, connectionId: undefined };
    mockedRead.mockResolvedValue({ state: 'paired', connection: legacy });
    mockedSave.mockRejectedValue(new Error('Keychain unavailable.'));
    await expect(restoreConnection()).resolves.toEqual({
      ...legacy,
      connectionId: 'generated-id',
    });
    expect(processLedger.current(legacy)).toEqual({ ...legacy, connectionId: 'generated-id' });
  });

  it('reuses only the id, never the bearer, after a failed save', async () => {
    // A second id would orphan the first id's reservations and held codes.
    // Recording or saving the spent stored token would revive it, and
    // returning the renewed bearer would hand the screen a token no unlock
    // released.
    const legacy: Connection = { ...CONNECTION, connectionId: undefined };
    mockedRead.mockResolvedValue({ state: 'paired', connection: legacy });
    mockedSave.mockRejectedValue(new Error('Keychain unavailable.'));
    jest.mocked(randomUUID).mockReturnValueOnce('id-1').mockReturnValueOnce('id-2');
    const minted = await restoreConnection();
    const rotated = { ...ROTATED, connectionId: minted?.connectionId };
    if (minted !== null) processLedger.record(minted, rotated);
    const kept = { ...legacy, connectionId: 'id-1', refreshToken: ROTATED.refreshToken };

    await expect(restoreConnection()).resolves.toEqual(kept);
    expect(mockedSave).toHaveBeenLastCalledWith(kept);
    expect(processLedger.current(legacy)).toEqual(rotated);
    expect(mockedForgetHeld).toHaveBeenCalledTimes(2);
    expect(mockedSave).toHaveBeenCalledTimes(2);
  });

  it('stores the id only once the unattributed stash is confirmed gone', async () => {
    // A stored id skips the clear on every later launch, so storing it after a
    // clear that failed would leave messages no pairing can account for on
    // offer for good. The user stays signed in, and a later restore reuses the
    // id and tries the clear again.
    const legacy: Connection = { ...CONNECTION, connectionId: undefined };
    mockedRead.mockResolvedValue({ state: 'paired', connection: legacy });
    mockedForgetHeld.mockResolvedValueOnce(false);
    jest.mocked(randomUUID).mockReturnValueOnce('id-1').mockReturnValueOnce('id-2');
    const withId = { ...legacy, connectionId: 'id-1' };

    await expect(restoreConnection()).resolves.toEqual(withId);
    expect(mockedSave).not.toHaveBeenCalled();

    await expect(restoreConnection()).resolves.toEqual(withId);
    expect(mockedForgetHeld).toHaveBeenCalledTimes(2);
    expect(mockedSave).toHaveBeenCalledTimes(1);
    expect(mockedSave).toHaveBeenCalledWith(withId);
  });
});

describe('refreshConnection for a pairing stored without an id', () => {
  it('stores a migrated id with the rotated pair only once the stash is cleared', async () => {
    // A restore whose clear failed leaves the id in the process ledger alone. A
    // refresh saves the pair it renews, so it must not store that id behind the
    // clear's back; the rotated tokens are saved regardless, because the
    // presented one is already spent.
    const legacy: Connection = { ...CONNECTION, connectionId: undefined };
    mockedRead.mockResolvedValue({ state: 'paired', connection: legacy });
    mockedForgetHeld.mockResolvedValueOnce(false).mockResolvedValueOnce(false);
    jest.mocked(randomUUID).mockReturnValueOnce('id-1').mockReturnValueOnce('id-2');
    await expect(restoreConnection()).resolves.toMatchObject({ connectionId: 'id-1' });
    expect(mockedSave).not.toHaveBeenCalled();

    const failed = await refreshConnection(currentPairing());
    const renewed = { ...ROTATED, connectionId: 'id-1' };
    expect(failed).toMatchObject({ status: 'refreshed', connection: renewed });
    expect(mockedSave).toHaveBeenLastCalledWith({ ...ROTATED, connectionId: undefined });

    mockedRead.mockResolvedValue({
      state: 'paired',
      connection: { ...ROTATED, connectionId: undefined },
    });
    mockedRefresh.mockResolvedValueOnce({
      accessToken: 'access-3',
      refreshToken: 'refresh-3',
      expiresAt: ROTATED.expiresAt,
    });
    await refreshConnection(currentPairing());
    expect(mockedSave).toHaveBeenLastCalledWith({
      ...renewed,
      accessToken: 'access-3',
      refreshToken: 'refresh-3',
    });
    expect(mockedForgetHeld).toHaveBeenCalledTimes(3);
  });

  it('re-opens holding once a renewal stores the first id', async () => {
    // The restore could not clear the stash, so the id stayed out of storage
    // and holding stayed closed. Once a renewal stores it, no later restore
    // looks at this pairing again, so the renewal is the moment to re-open.
    const legacy: Connection = { ...CONNECTION, connectionId: undefined };
    mockedRead.mockResolvedValue({ state: 'paired', connection: legacy });
    mockedForgetHeld.mockResolvedValueOnce(false);
    await restoreConnection();
    jest.mocked(applyStashGate).mockClear();
    const order: string[] = [];
    mockedSave.mockImplementationOnce(async () => {
      await Promise.resolve();
      order.push('saved');
    });
    jest.mocked(applyStashGate).mockImplementationOnce(() => {
      order.push('gate');
      return Promise.resolve({ allowed: true, pushed: true });
    });

    await refreshConnection(currentPairing());

    expect(mockedSave).toHaveBeenCalledWith({ ...ROTATED, connectionId: 'generated-id' });
    expect(jest.mocked(applyStashGate).mock.calls).toEqual([[]]);
    expect(order).toEqual(['saved', 'gate']);
  });

  it('answers a renewal without waiting for holding to re-open', async () => {
    // The caller's wait for the renewal is bounded; a flag write that stalls
    // must not spend it and turn a good renewal into a refusal.
    const legacy: Connection = { ...CONNECTION, connectionId: undefined };
    mockedRead.mockResolvedValue({ state: 'paired', connection: legacy });
    jest.mocked(applyStashGate).mockReturnValueOnce(new Promise(() => undefined));

    await expect(refreshConnection(currentPairing())).resolves.toMatchObject({
      status: 'refreshed',
    });
  });
});
