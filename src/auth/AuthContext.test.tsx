/**
 * Proves a disconnect or re-pair releases the old push registration.
 *
 * The token is registered under one bearer. Removing the local pairing without
 * telling the importer leaves a push channel that can still reach this device,
 * and a re-pair would register a second account without releasing the first.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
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
  restoreConnection,
  toSession,
} from './appSession';
import { AuthProvider, useAuth } from './AuthContext';
import type { Connection } from './connectionStore';
import { migrateLegacySecrets } from './connectionStore';
import { changePairing } from './pairingGeneration';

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
 * Renders the auth state and the two actions under test.
 * @returns The probe element.
 */
function Probe(): ReactElement {
  const auth = useAuth();
  return (
    <>
      <Text testID="status">{auth.status}</Text>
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

describe('push registration lifecycle', () => {
  it('releases the old token after a successful re-pair and registers the new one after it', async () => {
    await render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );
    await screen.findByText('connected');

    const order: string[] = [];
    mockedUnregister.mockImplementation(() => {
      order.push('unregister');
      return Promise.resolve({ ok: true });
    });
    mockedSignIn.mockImplementation(() => {
      order.push('sign-in');
      return Promise.resolve({
        accessToken: 'new-bearer',
        refreshToken: 'new-refresh',
        expiresAt: 2_000_000_900_000,
      });
    });
    mockedAdopt.mockImplementation(() => {
      order.push('adopt');
      return Promise.resolve();
    });

    await fireEvent.press(screen.getByText('connect'));

    await waitFor(() => {
      expect(mockedUnregister).toHaveBeenCalledWith(
        expect.objectContaining({ baseUrl: 'https://old.example', token: 'old-bearer' }),
        'ExponentPushToken[device]',
      );
    });
    expect(order).toEqual(['sign-in', 'adopt', 'unregister']);
    expect(mockedAdopt).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: 'https://new.example', accessToken: 'new-bearer' }),
    );
    expect(mockedUnregister).toHaveBeenCalledTimes(1);
  });

  it('does not register a connect that was disconnected during its token fetch', async () => {
    mockedRestore.mockResolvedValue(null);
    let resolveToken: (token: string) => void = () => undefined;
    mockedPushToken.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveToken = resolve;
        }),
    );

    await render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );
    await screen.findByText('disconnected');
    await fireEvent.press(screen.getByText('connect'));
    await screen.findByText('connected');
    await fireEvent.press(screen.getByText('disconnect'));
    await screen.findByText('disconnected');

    resolveToken('ExponentPushToken[device]');
    await waitFor(() => {
      expect(mockedUnregister).toHaveBeenCalledTimes(1);
    });
    expect(mockedRegister).not.toHaveBeenCalled();
  });

  it('still releases the old pairing when a connect lands while its token is pending', async () => {
    let resolveToken: (token: string) => void = () => undefined;
    mockedPushToken.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveToken = resolve;
        }),
    );
    const order: string[] = [];
    mockedUnregister.mockImplementation((session) => {
      order.push(`release:${session.baseUrl}`);
      return Promise.resolve({ ok: true });
    });
    mockedRegister.mockImplementation((session) => {
      order.push(`register:${session.baseUrl}`);
      return Promise.resolve({ ok: true });
    });

    await render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );
    await screen.findByText('connected');
    await fireEvent.press(screen.getByText('disconnect'));
    await screen.findByText('disconnected');
    await fireEvent.press(screen.getByText('connect'));
    await screen.findByText('connected');
    expect(mockedUnregister).not.toHaveBeenCalled();

    resolveToken('ExponentPushToken[device]');
    await waitFor(() => {
      expect(order).toEqual(['release:https://old.example', 'register:https://new.example']);
    });
  });

  it('registers the new pairing only after a pending disconnect release settles', async () => {
    let settle: (value: { ok: boolean }) => void = () => undefined;
    mockedUnregister.mockReturnValueOnce(
      new Promise((resolve) => {
        settle = resolve;
      }),
    );
    const order: string[] = [];
    mockedRegister.mockImplementation(() => {
      order.push('register');
      return Promise.resolve({ ok: true });
    });

    await render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );
    await screen.findByText('connected');
    await fireEvent.press(screen.getByText('disconnect'));
    await screen.findByText('disconnected');
    await fireEvent.press(screen.getByText('connect'));
    await waitFor(() => {
      expect(mockedSignIn).toHaveBeenCalledTimes(1);
    });

    expect(order).toEqual([]);
    settle({ ok: true });
    await waitFor(() => {
      expect(mockedRegister).toHaveBeenCalledTimes(1);
    });
  });

  it('leaves the final pairing unregistered through Disconnect, Connect, Disconnect', async () => {
    let settleA: (value: { ok: boolean }) => void = () => undefined;
    const aRelease = new Promise<{ ok: boolean }>((resolve) => {
      settleA = resolve;
    });
    const order: string[] = [];
    mockedUnregister.mockImplementation((session) => {
      order.push(`release:${session.baseUrl}`);
      return session.baseUrl === 'https://old.example' ? aRelease : Promise.resolve({ ok: true });
    });
    mockedRegister.mockImplementation((session) => {
      order.push(`register:${session.baseUrl}`);
      return Promise.resolve({ ok: true });
    });

    await render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );
    await screen.findByText('connected');
    await fireEvent.press(screen.getByText('disconnect'));
    await screen.findByText('disconnected');
    await fireEvent.press(screen.getByText('connect'));
    await screen.findByText('connected');
    await fireEvent.press(screen.getByText('disconnect'));
    await screen.findByText('disconnected');

    expect(order).toEqual(['release:https://old.example']);
    settleA({ ok: true });
    await waitFor(() => {
      // B was disconnected before its queued registration ran, so it is
      // skipped; only the two releases happen, and no token is left behind.
      expect(order).toEqual(['release:https://old.example', 'release:https://new.example']);
    });
    expect(mockedRegister).not.toHaveBeenCalled();
  });

  it('does not release when the drop belongs to a newer sign-in', async () => {
    mockedDrop.mockResolvedValue(false);
    await render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );
    await screen.findByText('connected');

    await fireEvent.press(screen.getByText('disconnect'));

    await waitFor(() => {
      expect(mockedDrop).toHaveBeenCalledTimes(1);
    });
    expect(mockedUnregister).not.toHaveBeenCalled();
    expect(screen.getByTestId('status')).toHaveTextContent('connected');
  });

  it('leaves the old registration alone when the new sign-in fails', async () => {
    await render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );
    await screen.findByText('connected');
    mockedSignIn.mockRejectedValue(new Error('cancelled'));

    await fireEvent.press(screen.getByText('connect'));

    await waitFor(() => {
      expect(mockedSignIn).toHaveBeenCalledTimes(1);
    });
    expect(mockedUnregister).not.toHaveBeenCalled();
  });

  it('unregisters on disconnect and still clears local state when it fails', async () => {
    mockedUnregister.mockRejectedValue(new Error('offline'));
    await render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );
    await screen.findByText('connected');

    await fireEvent.press(screen.getByText('disconnect'));

    await screen.findByText('disconnected');
    expect(mockedUnregister).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: 'https://old.example', token: 'old-bearer' }),
      'ExponentPushToken[device]',
    );
    expect(mockedPushToken).toHaveBeenCalledWith({ requestPermission: false });
    expect(mockedDrop).toHaveBeenCalledTimes(1);
    expect(mockedUnregister).toHaveBeenCalledTimes(1);
  });
});
