/**
 * Proves a release reads the pairing as it is once storage has answered.
 *
 * Disconnect and Connect both await storage, and Connect also awaits a browser
 * sign-in. A renewal can rotate the bearer, or another action can release the
 * pairing, while they wait; a release built from the pairing as it was when
 * the action began would send a stale bearer or release the same pairing twice.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type { ReactElement } from 'react';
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
  restoreConnection,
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
 * Renders the auth state and the actions under test.
 * @returns The probe element.
 */
function Probe(): ReactElement {
  const auth = useAuth();
  return (
    <>
      <Text testID="status">{auth.status}</Text>
      <Text testID="bearer">{auth.connection?.token ?? ''}</Text>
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
          void auth.disconnect();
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

    await waitFor(() => {
      expect(mockedDrop).toHaveBeenCalledTimes(2);
    });
    await act(async () => {
      await Promise.resolve();
    });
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
