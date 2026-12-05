/**
 * Regression tests for a sign-in or Disconnect that lands inside a capture.
 *
 * Each test fixes one order of events that the property beside this file only
 * reaches by chance: a capture loads importer A's session, and the user moves
 * away from A before the capture sends. The code must not go to A.
 */
import * as SecureStore from 'expo-secure-store';

import { submitOtpUnattended } from '../api/importerClient';
import { adoptConnection, dropConnection } from '../auth/appSession';
import { type Connection, loadConnection, saveConnection } from '../auth/connectionStore';
import { currentPairing } from '../auth/pairingGeneration';
import { processLedger } from '../auth/tokenLedger';
import { closeAutoReadWindow } from './otpAutoReadWindow';
import { captureSendAllowed, submitWhileAllowed } from './otpBackgroundGate';
import { createUnattendedSession } from './otpBackgroundSession';
import { autoSubmitFromMessage } from './otpBackgroundSubmit';
import { clearOtpChannel } from './otpChannelStore';
import type { StashedMessage } from './otpStash';
import { drainStash } from './otpStashDrain';
import { applyStashGate, forgetHeldMessages } from './otpStashGate';

jest.mock('./otpAutoReadPermission', () => ({
  checkReceiveSms: jest.fn().mockResolvedValue(true),
  isAutoReadBuild: () => true,
}));
jest.mock('expo-secure-store');
jest.mock('../api/importerClient', () => ({ submitOtpUnattended: jest.fn() }));
jest.mock('./biometrics', () => ({ authenticateBiometric: jest.fn() }));
jest.mock('./otpStashGate', () => ({
  applyStashGate: jest.fn(),
  forgetHeldMessages: jest.fn(),
  keepStashGateClosed: async (work: () => Promise<unknown>) => {
    mockClosings += 1;
    try {
      return await work();
    } finally {
      mockClosings -= 1;
    }
  },
}));
jest.mock('./otpChannelStore', () => ({
  ...jest.requireActual<Record<string, unknown>>('./otpChannelStore'),
  clearOtpChannel: jest.fn(),
}));
jest.mock('./otpAutoReadWindow', () => ({
  ...jest.requireActual<Record<string, unknown>>('./otpAutoReadWindow'),
  closeAutoReadWindow: jest.fn(),
}));

const mockedGet = jest.mocked(SecureStore.getItemAsync);
const mockedSet = jest.mocked(SecureStore.setItemAsync);
const mockedDelete = jest.mocked(SecureStore.deleteItemAsync);
const mockedSubmit = jest.mocked(submitOtpUnattended);
const mockedForget = jest.mocked(forgetHeldMessages);
const mockedGate = jest.mocked(applyStashGate);

/** How many pairing changes hold the gate closed right now. */
let mockClosings = 0;

const NOW = 1_700_000_000_000;
const TOKEN_TTL = 15 * 60_000;
const CONNECTION_KEY = 'importer.connection.v2';
const IMPORTER_A = 'https://a.example.ts.net';
const IMPORTER_B = 'https://b.example.ts.net';
const LIVE = { id: 'req-1', bankId: 'onezero', createdAt: NOW, deadline: NOW + 60_000 };

/**
 * A held message carrying one code.
 * @param id - The message's identity.
 * @param code - The code in its body.
 * @param connectionId - The pairing the message was captured under.
 * @returns The message as the native side would hold it.
 */
function message(id: string, code: string, connectionId: string): StashedMessage {
  return {
    id,
    body: `Your code is ${code}`,
    sender: 'BANK',
    receivedAt: NOW - 1_000,
    attempted: [],
    connectionId,
  };
}

/**
 * The pair a sign-in to an importer would be issued.
 * @param baseUrl - The importer signed in to.
 * @returns The pair as storage keeps it, with a live access token.
 */
function pairFor(baseUrl: string): Connection {
  return {
    connectionId: baseUrl,
    baseUrl,
    accessToken: `access-${baseUrl}`,
    refreshToken: `refresh-${baseUrl}`,
    expiresAt: NOW + TOKEN_TTL,
  };
}

const userChanges: [string, () => Promise<unknown>][] = [
  ['signs in to another importer', () => adoptConnection(pairFor(IMPORTER_B))],
  ['disconnects', () => dropConnection()],
];

let storage: Map<string, string>;
let held: StashedMessage[];

/**
 * Loads a session the way background capture does, under the refresh lock.
 * @returns The session for the pairing stored now, labelled with its number.
 */
function loadSession(): ReturnType<ReturnType<typeof createUnattendedSession>> {
  return createUnattendedSession({
    allowed: captureSendAllowed,
    load: loadConnection,
    save: saveConnection,
    refresh: () => Promise.reject(new Error('a live token needs no renewal')),
    now: () => NOW,
    ledger: processLedger,
    pairing: currentPairing,
  })();
}

/** Claims already taken in this test, keyed as the real ledger keys them. */
let claims: Set<string>;

/** The part of a reservation this fake keys its claims by. */
interface RequestKey {
  readonly connectionId: string;
  readonly requestId: string;
}

/**
 * The ledger ports the send now requires, in memory.
 * @returns Claim, release and spent ports for one test.
 */
function ledgerPorts() {
  return {
    claim: ({ connectionId, requestId }: RequestKey) => {
      const key = `${connectionId}:${requestId}`;
      if (claims.has(key)) return Promise.resolve(false);
      claims.add(key);
      return Promise.resolve(true);
    },
    release: ({ connectionId, requestId }: RequestKey) => {
      claims.delete(`${connectionId}:${requestId}`);
      return Promise.resolve();
    },
    isSpent: () => Promise.resolve(false),
    spentAmong: () => Promise.resolve(new Set<string>()),
    markSpent: () => Promise.resolve(),
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  claims = new Set();
  processLedger.forget();
  storage = new Map([
    ['otp.autoRead.v1', 'true'],
    ['otp.autoSubmit.v1', 'true'],
    // The cached channel is bound to the pairing that confirmed it.
    ['otp.channel.v1', JSON.stringify({ connectionId: IMPORTER_A, channel: 'app' })],
    [CONNECTION_KEY, JSON.stringify(pairFor(IMPORTER_A))],
  ]);
  held = [message('old', '481920', IMPORTER_A)];
  mockedGet.mockImplementation((key) => Promise.resolve(storage.get(key) ?? null));
  mockedSet.mockImplementation((key, value) => {
    storage.set(key, value);
    return Promise.resolve();
  });
  mockedDelete.mockImplementation((key) => {
    storage.delete(key);
    return Promise.resolve();
  });
  mockedForget.mockImplementation(() => {
    held = [];
    return Promise.resolve(true);
  });
  mockedSubmit.mockResolvedValue({ ok: true });
});

describe('a drain that loaded the session before the user moved away', () => {
  it.each(userChanges)(
    'does not send a code that arrived after the user %s',
    async (_label, change) => {
      let reads = 0;
      const outcome = await drainStash({
        loadSession,
        getPending: () => Promise.resolve([LIVE]),
        submit: submitWhileAllowed,
        ...ledgerPorts(),
        now: () => NOW,
        list: async () => {
          reads += 1;
          if (reads === 2) {
            // Between loading A's session and reading the held messages again,
            // the change forgets A's code and a new text arrives.
            await change();
            held = [message('new', '735102', IMPORTER_B)];
          }
          return [...held];
        },
        consume: (id) => {
          held = held.filter((entry) => entry.id !== id);
          return Promise.resolve();
        },
        markAttempt: () => Promise.resolve(),
        stillOwned: () => true,
        remainingMs: () => 60_000,
      });

      expect(reads).toBe(2);
      // The only held code was captured under the new pairing, so the old
      // session's stash is empty; nothing was sent either way.
      expect(outcome).toBe('empty');
      expect(mockedSubmit).not.toHaveBeenCalled();
      // The code was never chosen against the old pairing, so it stays held for
      // the pairing it was actually captured under.
      expect(held.map((entry) => entry.id)).toEqual(['new']);
    },
  );
});

describe('a capture under the pairing the user moved to', () => {
  it('sends a held code captured under the new pairing', async () => {
    await adoptConnection(pairFor(IMPORTER_B));
    // The screen's channel refresh confirms the new pairing's channel.
    storage.set('otp.channel.v1', JSON.stringify({ connectionId: IMPORTER_B, channel: 'app' }));
    held = [message('new', '735102', IMPORTER_B)];

    const outcome = await drainStash({
      loadSession,
      getPending: () => Promise.resolve([LIVE]),
      submit: submitWhileAllowed,
      ...ledgerPorts(),
      now: () => NOW,
      list: () => Promise.resolve([...held]),
      consume: (id) => {
        held = held.filter((entry) => entry.id !== id);
        return Promise.resolve();
      },
      markAttempt: () => Promise.resolve(),
      stillOwned: () => true,
      remainingMs: () => 60_000,
    });

    expect(outcome).toBe('submitted');
    expect(mockedSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: IMPORTER_B }),
      LIVE.id,
      '735102',
    );
  });
});

describe('a capture from the waking message that loaded the session first', () => {
  it.each(userChanges)(
    'does not send the code when the user %s before it is sent',
    async (_label, change) => {
      const outcome = await autoSubmitFromMessage('Your code is 481920', {
        loadSession,
        getPending: async () => {
          await change();
          return [LIVE];
        },
        submit: submitWhileAllowed,
        capturedConnectionId: IMPORTER_A,
        ...ledgerPorts(),
        now: () => NOW,
        remainingMs: () => 60_000,
      });

      expect(outcome).toBe('not-allowed');
      expect(mockedSubmit).not.toHaveBeenCalled();
    },
  );
});

describe('the receiver flag while the user moves away', () => {
  it.each(userChanges)(
    'holds the gate closed from before the first write until the clean-up when the user %s',
    async (_label, change) => {
      // A switch or channel sync that started inside this window would read
      // the outgoing pairing's channel and could re-open holding beside it.
      const steps: { readonly step: string; readonly closed: boolean }[] = [];
      const note = (step: string): void => {
        steps.push({ step, closed: mockClosings > 0 });
      };
      mockedSet.mockImplementation((key, value) => {
        note(key);
        storage.set(key, value);
        return Promise.resolve();
      });
      mockedDelete.mockImplementation((key) => {
        note(key);
        storage.delete(key);
        return Promise.resolve();
      });
      mockedGate.mockImplementation(() => {
        note('gate');
        return Promise.resolve({ allowed: false, pushed: true });
      });
      jest.mocked(closeAutoReadWindow).mockImplementation(() => {
        note('window');
      });
      mockedForget.mockImplementation(() => {
        note('forget');
        return Promise.resolve(true);
      });
      jest.mocked(clearOtpChannel).mockImplementation(() => {
        note('channel');
        return Promise.resolve();
      });

      await change();

      expect(steps.filter(({ closed }) => !closed)).toEqual([]);
      const names = steps.map(({ step }) => step);
      expect(names.indexOf('gate')).toBeGreaterThanOrEqual(0);
      expect(names.indexOf('gate')).toBeLessThan(names.indexOf(CONNECTION_KEY));
      // The clean-up follows the pairing write, and a last forced close
      // follows the clean-up, so no sync in between re-opened holding.
      for (const step of ['window', 'forget', 'channel']) {
        expect(names.indexOf(step)).toBeGreaterThan(names.indexOf(CONNECTION_KEY));
        expect(names.indexOf(step)).toBeLessThan(names.lastIndexOf('gate'));
      }
      expect(mockedGate.mock.calls.every(([forced]) => forced === true)).toBe(true);
      expect(mockClosings).toBe(0);
    },
  );
});
