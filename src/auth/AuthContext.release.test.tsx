/**
 * Proves a release reads the pairing as it is once storage has answered.
 *
 * Disconnect and Connect both await storage, and Connect also awaits a browser
 * sign-in. A renewal can rotate the bearer, or another action can release the
 * pairing, while they wait; a release built from the pairing as it was when
 * the action began would send a stale bearer or release the same pairing twice.
 *
 * A renewal can outlive its pairing the same way, so what it reports once a
 * Disconnect and a new sign-in have landed must leave the new pairing alone.
 * A Disconnect or sign-in that fails to write changes the pairing number all
 * the same, and the pairing that survives it must stay renewable.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { type ReactElement, useEffect } from 'react';
import { Pressable, Text } from 'react-native';

import { unregisterDeviceUnattended } from '../api/deviceRegistration';
import { normalizeBaseUrl, registerDevice } from '../api/importerClient';
import { getPushToken } from '../push/pushRegistration';
import { signIn } from './appAuthFlow';
import {
  adoptConnection,
  dropConnection,
  ensureConnectionId,
  isExpiring,
  refreshConnection,
  type RefreshOutcome,
  restoreConnection,
  settledPairing,
  toSession,
} from './appSession';
import { AuthProvider, useAuth } from './AuthContext';
import type { Connection } from './connectionStore';
import { migrateLegacySecrets } from './connectionStore';
import { changePairing, currentPairing } from './pairingGeneration';

jest.mock('../api/importerClient', () => ({
  normalizeBaseUrl: jest.fn((value: string) => value),
  registerDevice: jest.fn(),
  setReauthHandler: jest.fn(),
  setSessionGuard: jest.fn(),
}));
jest.mock('../api/deviceRegistration', () => ({ unregisterDeviceUnattended: jest.fn() }));
jest.mock('../push/pushRegistration', () => ({ getPushToken: jest.fn() }));
jest.mock('./appAuthFlow', () => ({ signIn: jest.fn() }));
jest.mock('./appSession', () => ({
  adoptConnection: jest.fn(),
  dropConnection: jest.fn(),
  ensureConnectionId: jest.fn((connection: Connection) => connection),
  isExpiring: jest.fn(() => false),
  refreshConnection: jest.fn(),
  restoreConnection: jest.fn(),
  settledPairing: jest.fn(),
  toSession: jest.fn((connection: Connection) => ({
    baseUrl: connection.baseUrl,
    token: connection.accessToken,
    connectionId: connection.connectionId,
  })),
}));
jest.mock('./connectionStore', () => ({ migrateLegacySecrets: jest.fn() }));

const mockedUnregister = jest.mocked(unregisterDeviceUnattended);
const mockedRegister = jest.mocked(registerDevice);
const mockedPushToken = jest.mocked(getPushToken);
const mockedSignIn = jest.mocked(signIn);
const mockedAdopt = jest.mocked(adoptConnection);
const mockedDrop = jest.mocked(dropConnection);
const mockedRestore = jest.mocked(restoreConnection);
const mockedRefresh = jest.mocked(refreshConnection);
const mockedSettled = jest.mocked(settledPairing);
const mockedExpiring = jest.mocked(isExpiring);
const mockedCleanLegacy = jest.mocked(migrateLegacySecrets);
const mockedNormalize = jest.mocked(normalizeBaseUrl);
const mockedEnsureId = jest.mocked(ensureConnectionId);
const mockedToSession = jest.mocked(toSession);

const OLD: Connection = {
  connectionId: 'pair-1',
  baseUrl: 'https://old.example',
  accessToken: 'old-bearer',
  refreshToken: 'old-refresh',
  expiresAt: 2_000_000_000_000,
};

/**
 * Lets pending renewals and the renders they cause settle.
 */
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  });
}

/**
 * Renders the auth state and the actions under test.
 * @returns The probe element.
 */
function Probe(): ReactElement {
  const auth = useAuth();
  return (
    <>
      <Text testID="status">{auth.status}</Text>
      <Text testID="bearer">{auth.connection?.token ?? ''}</Text>
      <Text testID="expired">{String(auth.sessionExpired)}</Text>
      <Pressable
        accessibilityRole="button"
        onPress={() => {
          void auth.reauthenticate();
        }}
      >
        <Text>renew</Text>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        onPress={() => {
          void auth.connect('https://new.example').catch(() => undefined);
        }}
      >
        <Text>connect</Text>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        onPress={() => {
          void auth.disconnect().catch(() => undefined);
        }}
      >
        <Text>disconnect</Text>
      </Pressable>
    </>
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  mockedNormalize.mockImplementation((value) => value);
  mockedEnsureId.mockImplementation((connection) => connection);
  mockedToSession.mockImplementation((connection) => ({
    baseUrl: connection.baseUrl,
    token: connection.accessToken,
    connectionId: connection.connectionId,
  }));
  mockedExpiring.mockReturnValue(false);
  mockedCleanLegacy.mockResolvedValue();
  mockedRestore.mockResolvedValue(OLD);
  mockedPushToken.mockResolvedValue('ExponentPushToken[device]');
  mockedRegister.mockResolvedValue({ ok: true });
  mockedUnregister.mockResolvedValue({ ok: true });
  mockedAdopt.mockImplementation(() => {
    changePairing();
    return Promise.resolve();
  });
  mockedDrop.mockImplementation(() => {
    changePairing();
    return Promise.resolve(true);
  });
  mockedSettled.mockImplementation(() => Promise.resolve(currentPairing()));
  mockedSignIn.mockResolvedValue({
    accessToken: 'new-bearer',
    refreshToken: 'new-refresh',
    expiresAt: 2_000_000_900_000,
  });
});

describe('the pairing a release reads', () => {
  /**
   * Holds the next sign-in open until the test lets it finish.
   * @returns Completes the held sign-in.
   */
  function holdSignIn(): () => void {
    let finish: () => void = () => undefined;
    mockedSignIn.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => {
            resolve({
              accessToken: 'new-bearer',
              refreshToken: 'new-refresh',
              expiresAt: 2_000_000_900_000,
            });
          };
        }),
    );
    return () => {
      finish();
    };
  }

  it('does not release the old pairing twice when Disconnect lands during sign-in', async () => {
    const finishSignIn = holdSignIn();
    await render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );
    await screen.findByText('connected');

    await fireEvent.press(screen.getByText('connect'));
    await fireEvent.press(screen.getByText('disconnect'));
    await screen.findByText('disconnected');
    finishSignIn();
    await screen.findByText('connected');

    await waitFor(() => {
      expect(mockedRegister).toHaveBeenCalledTimes(1);
    });
    expect(mockedUnregister).toHaveBeenCalledTimes(1);
  });

  it('releases a re-pair with the bearer a renewal rotated during sign-in', async () => {
    const finishSignIn = holdSignIn();
    mockedRefresh.mockImplementation(() =>
      Promise.resolve({
        status: 'refreshed',
        connection: { ...OLD, accessToken: 'rotated-bearer' },
        pairing: currentPairing(),
      }),
    );
    await render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );
    await screen.findByText('connected');

    await fireEvent.press(screen.getByText('connect'));
    await fireEvent.press(screen.getByText('renew'));
    await waitFor(() => {
      expect(screen.getByTestId('bearer')).toHaveTextContent('rotated-bearer');
    });
    finishSignIn();

    await waitFor(() => {
      expect(mockedUnregister).toHaveBeenCalledTimes(1);
    });
    expect(mockedUnregister).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: 'https://old.example', token: 'rotated-bearer' }),
      'ExponentPushToken[device]',
    );
  });

  it('releases the pairing an ended renewal removed', async () => {
    mockedRefresh.mockResolvedValue({ status: 'ended', message: 'Signed out.', pairing: 7 });
    await render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );
    await screen.findByText('connected');

    await fireEvent.press(screen.getByText('renew'));

    await screen.findByText('disconnected');
    expect(mockedDrop).toHaveBeenCalledWith(7);
    await waitFor(() => {
      expect(mockedUnregister).toHaveBeenCalledWith(
        expect.objectContaining({ baseUrl: 'https://old.example', token: 'old-bearer' }),
        'ExponentPushToken[device]',
      );
    });
  });

  it('does not release again when a renewal ends after Disconnect', async () => {
    let endRenewal: () => void = () => undefined;
    mockedRefresh.mockImplementation(
      () =>
        new Promise((resolve) => {
          endRenewal = () => {
            resolve({ status: 'ended', message: 'No longer paired.', pairing: 0 });
          };
        }),
    );
    await render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );
    await screen.findByText('connected');

    await fireEvent.press(screen.getByText('renew'));
    await fireEvent.press(screen.getByText('disconnect'));
    await screen.findByText('disconnected');
    await waitFor(() => {
      expect(mockedUnregister).toHaveBeenCalledTimes(1);
    });
    endRenewal();
    await act(async () => {
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
    });

    // The renewal judged a pairing Disconnect already removed, so it neither
    // drops storage again nor releases the push token a second time.
    expect(mockedDrop).toHaveBeenCalledTimes(1);
    expect(mockedUnregister).toHaveBeenCalledTimes(1);
  });

  it('releases the pairing Disconnect dropped when a sign-in landed while it waited', async () => {
    let finishDrop: () => void = () => undefined;
    mockedDrop.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishDrop = () => {
            changePairing();
            resolve(true);
          };
        }),
    );
    const released: string[] = [];
    mockedUnregister.mockImplementation((session) => {
      released.push(session.token);
      return Promise.resolve({ ok: true });
    });
    await render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );
    await screen.findByText('connected');

    await fireEvent.press(screen.getByText('disconnect'));
    await fireEvent.press(screen.getByText('connect'));
    await waitFor(() => {
      expect(mockedRegister).toHaveBeenCalledTimes(1);
    });
    finishDrop();

    await screen.findByText('disconnected');
    await waitFor(() => {
      expect(released).toEqual(['old-bearer', 'new-bearer']);
    });
  });
});

describe('a renewal that outlived its pairing', () => {
  /**
   * Starts a renewal, then Disconnects and signs in again while it is held.
   * @returns Answers the renewal started for the pairing that was replaced.
   */
  async function renewThenRepair(): Promise<(outcome: RefreshOutcome) => void> {
    let answer: (outcome: RefreshOutcome) => void = () => undefined;
    mockedRefresh.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    await render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );
    await screen.findByText('connected');
    await fireEvent.press(screen.getByText('renew'));
    await fireEvent.press(screen.getByText('disconnect'));
    await screen.findByText('disconnected');
    await fireEvent.press(screen.getByText('connect'));
    await screen.findByText('connected');
    return (outcome) => {
      answer(outcome);
    };
  }

  it('does not mark the new pairing expired when the earlier renewal is declined', async () => {
    const answer = await renewThenRepair();

    answer({ status: 'declined', message: 'Unlock to reconnect to your importer.' });
    await settle();

    expect(screen.getByTestId('expired')).toHaveTextContent('false');
  });

  it('does not drop the new pairing when the earlier renewal ends', async () => {
    const answer = await renewThenRepair();

    answer({ status: 'ended', message: 'Signed out.', pairing: 0 });
    await settle();

    expect(screen.getByTestId('status')).toHaveTextContent('connected');
    expect(mockedDrop).toHaveBeenCalledTimes(1);
  });

  it('renews the new pairing itself rather than take the earlier renewal’s answer', async () => {
    const answer = await renewThenRepair();
    const renewed: Connection = {
      baseUrl: 'https://new.example',
      accessToken: 'renewed-bearer',
      refreshToken: 'renewed-refresh',
      expiresAt: 2_000_001_800_000,
    };
    mockedRefresh.mockImplementationOnce((expected) =>
      Promise.resolve({ status: 'refreshed', connection: renewed, pairing: expected }),
    );

    await fireEvent.press(screen.getByText('renew'));
    answer({ status: 'declined', message: 'Unlock to reconnect to your importer.' });

    await waitFor(() => {
      expect(screen.getByTestId('bearer')).toHaveTextContent('renewed-bearer');
    });
    expect(mockedRefresh).toHaveBeenLastCalledWith(currentPairing());
    expect(screen.getByTestId('expired')).toHaveTextContent('false');
  });

  it('prompts for the new pairing only once the earlier renewal has finished', async () => {
    const answer = await renewThenRepair();
    mockedRefresh.mockResolvedValueOnce({ status: 'declined', message: 'Unlock to reconnect.' });

    await fireEvent.press(screen.getByText('renew'));
    await settle();
    expect(mockedRefresh).toHaveBeenCalledTimes(1);

    answer({ status: 'declined', message: 'Unlock to reconnect to your importer.' });
    await waitFor(() => {
      expect(mockedRefresh).toHaveBeenCalledTimes(2);
    });
  });

  it('keeps sharing the new pairing’s renewal after the earlier one finishes', async () => {
    const answer = await renewThenRepair();
    let answerCurrent: (outcome: RefreshOutcome) => void = () => undefined;
    mockedRefresh.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answerCurrent = resolve;
        }),
    );
    await fireEvent.press(screen.getByText('renew'));
    answer({ status: 'declined', message: 'Unlock to reconnect to your importer.' });
    await waitFor(() => {
      expect(mockedRefresh).toHaveBeenCalledTimes(2);
    });

    await fireEvent.press(screen.getByText('renew'));
    await settle();

    expect(mockedRefresh).toHaveBeenCalledTimes(2);
    answerCurrent({ status: 'declined', message: 'Unlock to reconnect to your importer.' });
    await settle();
  });

  it('lets a request from a replaced pairing leave the current renewal shared', async () => {
    // A handler captured before the re-pair can still fire. Its pairing is gone,
    // so it must not take the slot from the current pairing's renewal, or the
    // next request would wait behind it and prompt a second time.
    const kept: { renew: (() => Promise<unknown>) | null } = { renew: null };
    function Keeper(): null {
      const { connection, reauthenticate } = useAuth();
      useEffect(() => {
        if (connection !== null) kept.renew ??= reauthenticate;
      }, [connection, reauthenticate]);
      return null;
    }
    let answerCurrent: (outcome: RefreshOutcome) => void = () => undefined;
    await render(
      <AuthProvider>
        <Keeper />
        <Probe />
      </AuthProvider>,
    );
    await screen.findByText('connected');
    await fireEvent.press(screen.getByText('disconnect'));
    await screen.findByText('disconnected');
    await fireEvent.press(screen.getByText('connect'));
    await screen.findByText('connected');
    mockedRefresh.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answerCurrent = resolve;
        }),
    );

    await fireEvent.press(screen.getByText('renew'));
    await act(() => {
      void kept.renew?.();
    });
    await fireEvent.press(screen.getByText('renew'));
    answerCurrent({ status: 'declined', message: 'Unlock to reconnect to your importer.' });
    await settle();

    expect(mockedRefresh).toHaveBeenCalledTimes(1);
  });

  it('leaves the pairing alone when a renewal reports it superseded', async () => {
    mockedRefresh.mockResolvedValueOnce({ status: 'superseded' });
    await render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );
    await screen.findByText('connected');

    await fireEvent.press(screen.getByText('renew'));
    await settle();

    expect(mockedRefresh).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('expired')).toHaveTextContent('false');
    expect(screen.getByTestId('status')).toHaveTextContent('connected');
  });
});

describe('a pairing change that failed to write', () => {
  const RENEWED: Connection = {
    ...OLD,
    accessToken: 'renewed-bearer',
    refreshToken: 'renewed-refresh',
    expiresAt: 2_000_001_800_000,
  };

  /**
   * Makes the next pairing change bump the pairing number, then fail to write.
   * @returns The rejected write.
   */
  function failedWrite(): Promise<never> {
    changePairing();
    return Promise.reject(new Error('Keystore unavailable.'));
  }

  beforeEach(() => {
    // Renews only the pairing it is asked for, as the real renewal does.
    mockedRefresh.mockImplementation((expected) =>
      Promise.resolve(
        expected === currentPairing()
          ? { status: 'refreshed', connection: RENEWED, pairing: expected }
          : { status: 'superseded' },
      ),
    );
  });

  it.each([
    ['Disconnect', 'disconnect', () => mockedDrop.mockImplementationOnce(failedWrite)],
    ['sign-in', 'connect', () => mockedAdopt.mockImplementationOnce(failedWrite)],
  ])('keeps the pairing a failed %s left renewable', async (_change, action, fail) => {
    fail();
    await render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );
    await screen.findByText('connected');

    await fireEvent.press(screen.getByText(action));
    await settle();
    await fireEvent.press(screen.getByText('renew'));

    await waitFor(() => {
      expect(screen.getByTestId('bearer')).toHaveTextContent('renewed-bearer');
    });
    expect(mockedRefresh).toHaveBeenLastCalledWith(currentPairing());
    expect(screen.getByTestId('status')).toHaveTextContent('connected');
  });

  it('still ignores a renewal that began before the change failed', async () => {
    let answer: (outcome: RefreshOutcome) => void = () => undefined;
    mockedRefresh.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    mockedDrop.mockImplementationOnce(failedWrite);
    await render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );
    await screen.findByText('connected');
    await fireEvent.press(screen.getByText('renew'));
    const asked = currentPairing();

    await fireEvent.press(screen.getByText('disconnect'));
    await settle();
    answer({ status: 'refreshed', connection: RENEWED, pairing: asked });
    await settle();

    expect(screen.getByTestId('bearer')).toHaveTextContent('old-bearer');
  });

  it('does not bring back a pairing the screen had already let go of', async () => {
    mockedRestore.mockResolvedValueOnce(null);
    mockedAdopt.mockImplementationOnce(failedWrite);
    await render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );
    await screen.findByText('disconnected');

    await fireEvent.press(screen.getByText('connect'));
    await settle();
    await fireEvent.press(screen.getByText('renew'));
    await settle();

    expect(mockedSettled).toHaveBeenCalledTimes(1);
    expect(mockedRefresh).not.toHaveBeenCalled();
    expect(screen.getByTestId('status')).toHaveTextContent('disconnected');
  });

  it('leaves the screen to a change that landed after the number was read', async () => {
    let release: () => void = () => undefined;
    mockedSettled.mockImplementationOnce(() => {
      const pairing = currentPairing();
      return new Promise((resolve) => {
        release = () => {
          resolve(pairing);
        };
      });
    });
    mockedDrop.mockImplementationOnce(failedWrite);
    await render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );
    await screen.findByText('connected');
    await fireEvent.press(screen.getByText('disconnect'));
    await settle();
    await fireEvent.press(screen.getByText('connect'));
    await waitFor(() => {
      expect(screen.getByTestId('bearer')).toHaveTextContent('new-bearer');
    });

    release();
    await settle();
    await fireEvent.press(screen.getByText('renew'));

    await waitFor(() => {
      expect(screen.getByTestId('bearer')).toHaveTextContent('renewed-bearer');
    });
    expect(mockedRefresh).toHaveBeenLastCalledWith(currentPairing());
  });
});
