/**
 * Property-based test for a sign-in or Disconnect while background capture runs.
 *
 * A capture loads a session, then reads the held messages and the importer's
 * pending request before it sends a code, and the user can sign in to another
 * importer or disconnect during any of those waits. A message can also arrive
 * at any moment, including just after the change forgot the ones held before
 * it. Whichever path the code takes — straight from the message that woke the
 * app, or from the held messages — nothing may go to the importer the user
 * moved away from once the change is stored.
 */
import * as SecureStore from 'expo-secure-store';
import * as fc from 'fast-check';

import { submitOtpUnattended } from '../api/importerClient';
import { adoptConnection, dropConnection } from '../auth/appSession';
import { type Connection, loadConnection, saveConnection } from '../auth/connectionStore';
import { currentPairing } from '../auth/pairingGeneration';
import { processLedger } from '../auth/tokenLedger';
import { captureSendAllowed, submitWhileAllowed } from './otpBackgroundGate';
import { createUnattendedSession } from './otpBackgroundSession';
import { autoSubmitFromMessage } from './otpBackgroundSubmit';
import { SendRefusedError } from './otpCaptureSwitch';
import { saveOtpChannel } from './otpChannelStore';
import type { StashedMessage } from './otpStash';
import { drainStash } from './otpStashDrain';
import { forgetHeldMessages } from './otpStashGate';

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
  keepStashGateClosed: (work: () => Promise<unknown>) => work(),
}));
jest.mock('./otpChannelStore', () => ({
  ...jest.requireActual<Record<string, unknown>>('./otpChannelStore'),
  clearOtpChannel: jest.fn(),
}));

const mockedGet = jest.mocked(SecureStore.getItemAsync);
const mockedSet = jest.mocked(SecureStore.setItemAsync);
const mockedDelete = jest.mocked(SecureStore.deleteItemAsync);
const mockedSubmit = jest.mocked(submitOtpUnattended);
const mockedForget = jest.mocked(forgetHeldMessages);

const NOW = 1_700_000_000_000;
const TOKEN_TTL = 15 * 60_000;
const CONNECTION_KEY = 'importer.connection.v2';
const IMPORTER_A = 'https://a.example.ts.net';
const IMPORTER_B = 'https://b.example.ts.net';
const LIVE = { id: 'req-1', bankId: 'onezero', createdAt: NOW, deadline: NOW + 60_000 };
// Long enough to outlast a drain that renews an expired token, which takes the
// most scheduler steps of any capture before it sends.
const MAX_DELAY_TURNS = 24;

type Change = 'sign-in' | 'disconnect';
type Path = 'from-message' | 'from-held';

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
 * @param expiresAt - When its access token expires.
 * @returns The pair as storage keeps it.
 */
function pairFor(baseUrl: string, expiresAt: number): Connection {
  return {
    connectionId: baseUrl,
    baseUrl,
    accessToken: `access-${baseUrl}`,
    refreshToken: `refresh-${baseUrl}`,
    expiresAt,
  };
}

describe('changing the pairing while capture runs (property)', () => {
  const reached: Record<Path, { sentToA: number; refused: number; loadedB: number }> = {
    'from-message': { sentToA: 0, refused: 0, loadedB: 0 },
    'from-held': { sentToA: 0, refused: 0, loadedB: 0 },
  };

  afterAll(() => {
    // Guards against a property that holds only because the race never ran:
    // on each path some run sent to A, some run loaded A's session and then
    // had its send refused because the change landed before it started, and
    // some run loaded B's session with B's channel confirmed, where nothing
    // but the captured pairing keeps A's code from going to B.
    for (const [path, counts] of Object.entries(reached)) {
      expect({
        path,
        sentToA: counts.sentToA > 0,
        refused: counts.refused > 0,
        loadedB: counts.loadedB > 0,
      }).toEqual({ path, sentToA: true, refused: true, loadedB: true });
    }
  });

  it('sends no code to the importer the user moved away from', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.record({
          expired: fc.boolean(),
          captures: fc.integer({ min: 1, max: 2 }),
          change: fc.constantFrom<Change>('sign-in', 'disconnect'),
          path: fc.constantFrom<Path>('from-message', 'from-held'),
          changeAfter: fc.nat({ max: MAX_DELAY_TURNS }),
          arrivalAfter: fc.nat({ max: MAX_DELAY_TURNS }),
        }),
        async (s, { expired, captures, change, path, changeAfter, arrivalAfter }) => {
          processLedger.forget();
          const storage = new Map<string, string>([
            ['otp.autoRead.v1', 'true'],
            ['otp.autoSubmit.v1', 'true'],
            // The cached channel is bound to the pairing that confirmed it.
            ['otp.channel.v1', JSON.stringify({ connectionId: IMPORTER_A, channel: 'app' })],
            [
              CONNECTION_KEY,
              JSON.stringify(pairFor(IMPORTER_A, expired ? NOW - 1 : NOW + TOKEN_TTL)),
            ],
          ]);
          let held: StashedMessage[] = [message('old', '481920', IMPORTER_A)];
          const events: string[] = [];
          const later = <T>(effect: () => T): Promise<T> =>
            s.schedule(Promise.resolve()).then(effect);
          // Waits a number of scheduler turns before running the effect. A start
          // made on the first turn is picked among a handful of pending steps and
          // nearly always lands early; waiting lets it land after a capture has
          // already loaded its session, re-read the held messages, or sent.
          const after = <T>(turns: number, effect: () => T): Promise<T> =>
            turns === 0
              ? later(effect)
              : later(() => undefined).then(() => after(turns - 1, effect));

          // A read samples storage when it is asked, so it can answer for the
          // moment before a write that lands while it is still on its way.
          mockedGet.mockImplementation((key) => {
            const value = storage.get(key) ?? null;
            return later(() => value);
          });
          mockedSet.mockImplementation((key, value) =>
            later(() => {
              storage.set(key, value);
              if (key !== CONNECTION_KEY) return;
              const { baseUrl } = JSON.parse(value) as { baseUrl: string };
              if (baseUrl === IMPORTER_B) events.push('B stored');
            }),
          );
          mockedDelete.mockImplementation((key) =>
            later(() => {
              storage.delete(key);
              if (key === CONNECTION_KEY) events.push('A cleared');
            }),
          );
          mockedForget.mockImplementation(() =>
            later(() => {
              held = [];
              return true;
            }),
          );
          mockedSubmit.mockImplementation((session, requestId, code) => {
            events.push(`sent ${code}/${requestId} to ${session.baseUrl}`);
            return later(() => ({ ok: true }));
          });

          const loader = createUnattendedSession({
            allowed: captureSendAllowed,
            load: loadConnection,
            save: saveConnection,
            refresh: (baseUrl) =>
              later(() => ({
                accessToken: `access-renewed-${baseUrl}`,
                refreshToken: `refresh-renewed-${baseUrl}`,
                expiresAt: NOW + TOKEN_TTL,
              })),
            now: () => NOW,
            ledger: processLedger,
            pairing: currentPairing,
          });
          const ports = {
            loadSession: async () => {
              const session = await loader();
              if (session !== null) events.push(`loaded ${session.baseUrl}`);
              return session;
            },
            getPending: () => later(() => [LIVE]),
            submit: async (...args: Parameters<typeof submitWhileAllowed>) => {
              try {
                return await submitWhileAllowed(...args);
              } catch (error: unknown) {
                if (error instanceof SendRefusedError) events.push('refused');
                throw error;
              }
            },
            capturedConnectionId: IMPORTER_A,
            claim: () => Promise.resolve(true),
            release: () => Promise.resolve(),
            isSpent: () => Promise.resolve(false),
            spentAmong: () => Promise.resolve(new Set<string>()),
            markSpent: () => Promise.resolve(),
            now: () => NOW,
            remainingMs: () => 60_000,
          };
          const capture = (): Promise<unknown> =>
            later(() =>
              path === 'from-message'
                ? autoSubmitFromMessage('Your code is 481920', ports)
                : drainStash({
                    ...ports,
                    list: () => later(() => [...held]),
                    consume: (id) =>
                      later(() => {
                        held = held.filter((entry) => entry.id !== id);
                      }),
                    markAttempt: (id, requestId) =>
                      later(() => {
                        held = held.map((entry) =>
                          entry.id === id
                            ? { ...entry, attempted: [...entry.attempted, requestId] }
                            : entry,
                        );
                      }),
                    stillOwned: () => true,
                  }),
            ).catch(() => 'threw');
          const arrival = after(arrivalAfter, () => {
            held = [...held, message('new', '735102', IMPORTER_B)];
          });
          // Each capture starts at a moment the scheduler picks, and the change
          // and the new message after a generated number of turns, so the change
          // can land before a session is loaded, between the load and the send,
          // or after the send.
          // A sign-in ends with the user confirming B's channel, so B can be sent
          // to and only the captured pairing stands between A's code and B.
          const userChange = after(changeAfter, () =>
            change === 'sign-in'
              ? adoptConnection(pairFor(IMPORTER_B, NOW + TOKEN_TTL)).then(() =>
                  saveOtpChannel({ connectionId: IMPORTER_B, channel: 'app' }),
                )
              : dropConnection(),
          );

          await s.waitFor(
            Promise.all([...Array.from({ length: captures }, capture), arrival, userChange]),
          );

          const changed = events.findIndex(
            (event) => event === 'B stored' || event === 'A cleared',
          );
          if (events.some((event) => event.endsWith(`to ${IMPORTER_A}`)))
            reached[path].sentToA += 1;
          if (events.includes('refused')) reached[path].refused += 1;
          if (events.includes(`loaded ${IMPORTER_B}`)) reached[path].loadedB += 1;
          expect(changed).toBeGreaterThanOrEqual(0);
          expect(
            events.slice(changed + 1).some((event) => event.endsWith(`to ${IMPORTER_A}`)),
          ).toBe(false);
          expect(events).not.toContain(`sent 481920/${LIVE.id} to ${IMPORTER_B}`);
        },
      ),
      { numRuns: 1000 },
    );
  });
});
