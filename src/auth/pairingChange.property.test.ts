/**
 * Property-based tests for what survives a pairing change on the screen.
 *
 * The screen renews after an unlock, sign-in replaces the pairing, Disconnect
 * removes it, and the receiver holds codes all the while — and the secure store
 * can refuse to read or write at any point. For every such interleaving the
 * portal must never see a refresh token twice, storage and screen must end on
 * the pairing the user last chose, and no held code may outlive the pairing it
 * was captured for, because draining it later would send it to another one.
 * A pairing the screen still shows must stay renewable, even after a sign-in
 * or Disconnect that failed to write changed the pairing number under it.
 */
import * as fc from 'fast-check';

import { type AppTokens, refreshTokens, SessionEndedError } from '../api/appTokens';
import { authenticateBiometric } from '../lib/biometrics';
import { forgetHeldMessages } from '../lib/otpStashGate';
import { adoptConnection, dropConnection, refreshConnection, settledPairing } from './appSession';
import {
  clearConnection,
  type Connection,
  readConnection,
  saveConnection,
} from './connectionStore';
import { currentPairing } from './pairingGeneration';
import { processLedger } from './tokenLedger';

jest.mock('../api/appTokens', () => ({
  ...jest.requireActual<Record<string, unknown>>('../api/appTokens'),
  refreshTokens: jest.fn(),
}));
jest.mock('../lib/biometrics', () => ({ authenticateBiometric: jest.fn() }));
jest.mock('expo-crypto', () => ({ randomUUID: () => 'generated-id' }));
jest.mock('../lib/otpStashGate', () => ({
  applyStashGate: jest.fn(),
  forgetHeldMessages: jest.fn(),
  keepStashGateClosed: (work: () => Promise<unknown>) => work(),
}));
jest.mock('../lib/otpChannelStore', () => ({
  ...jest.requireActual<Record<string, unknown>>('../lib/otpChannelStore'),
  clearOtpChannel: jest.fn(),
}));
jest.mock('./connectionStore', () => ({
  clearConnection: jest.fn(),
  readConnection: jest.fn(),
  saveConnection: jest.fn(),
}));

const mockedRefresh = refreshTokens as jest.MockedFunction<typeof refreshTokens>;
const mockedUnlock = authenticateBiometric as jest.MockedFunction<typeof authenticateBiometric>;
const mockedForgetHeld = forgetHeldMessages as jest.MockedFunction<typeof forgetHeldMessages>;
const mockedRead = readConnection as jest.MockedFunction<typeof readConnection>;
const mockedSave = saveConnection as jest.MockedFunction<typeof saveConnection>;
const mockedClear = clearConnection as jest.MockedFunction<typeof clearConnection>;

const NOW = 1_700_000_000_000;
const TOKEN_TTL = 15 * 60_000;
const IMPORTER_A = 'https://a.example.ts.net';
const IMPORTER_B = 'https://b.example.ts.net';

type Op =
  | { readonly kind: 'unlock'; readonly approved: boolean }
  | { readonly kind: 'disconnect' }
  | { readonly kind: 'connect'; readonly baseUrl: string }
  | { readonly kind: 'hold' };

const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ kind: fc.constant('unlock' as const), approved: fc.boolean() }),
  fc.constant<Op>({ kind: 'disconnect' }),
  fc.record({
    kind: fc.constant('connect' as const),
    baseUrl: fc.constantFrom(IMPORTER_A, IMPORTER_B),
  }),
  fc.constant<Op>({ kind: 'hold' }),
);

/**
 * A portal that rotates like the real one: each session has one live refresh
 * token, and presenting any other token of that session ends it.
 * @returns The portal's operations and the replays it saw.
 */
function portal() {
  let issued = 0;
  let sessions = 0;
  const live = new Map<number, string>();
  const sessionOfToken = new Map<string, number>();
  const ended = new Set<number>();
  const replays: string[] = [];

  const issue = (session: number): AppTokens => {
    issued += 1;
    const tokens = {
      accessToken: `access-${String(issued)}`,
      refreshToken: `refresh-${String(issued)}`,
      expiresAt: NOW + TOKEN_TTL,
    };
    live.set(session, tokens.refreshToken);
    sessionOfToken.set(tokens.refreshToken, session);
    return tokens;
  };

  return {
    replays,
    sessionOf: (pair: Connection | null): number | null =>
      pair === null ? null : (sessionOfToken.get(pair.refreshToken) ?? -1),
    signIn: (baseUrl: string): Connection => {
      sessions += 1;
      return { baseUrl, ...issue(sessions) };
    },
    refresh: (refreshToken: string): AppTokens => {
      const session = sessionOfToken.get(refreshToken);
      if (session === undefined || ended.has(session)) throw new SessionEndedError();
      if (live.get(session) !== refreshToken) {
        replays.push(refreshToken);
        ended.add(session);
        throw new SessionEndedError();
      }
      return issue(session);
    },
  };
}

describe('pairing changes on the screen (property)', () => {
  it('never replays, ends where the user left it, and holds no code from another pairing', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.record({
          ops: fc.array(opArb, { minLength: 1, maxLength: 6 }),
          loadFailures: fc.array(fc.boolean(), { maxLength: 8 }),
          saveFailures: fc.array(fc.boolean(), { maxLength: 8 }),
          clearFailures: fc.array(fc.boolean(), { maxLength: 4 }),
        }),
        async (s, { ops, loadFailures, saveFailures, clearFailures }) => {
          processLedger.forget();
          const importer = portal();
          const initial = importer.signIn(IMPORTER_A);
          let stored: Connection | null = initial;
          let screen: Connection | null = initial;
          let screenPairing = currentPairing();
          let expected = importer.sessionOf(initial);
          let held: (number | null)[] = [];
          const strays: (number | null)[] = [];
          const unreadable = [...loadFailures];
          const unwritable = [...saveFailures];
          const undeletable = [...clearFailures];
          const unlocks: boolean[] = [];

          const later = <T>(effect: () => T): Promise<T> =>
            s.schedule(Promise.resolve()).then(effect);

          mockedRead.mockImplementation(() =>
            later(() => {
              if (unreadable.shift() === true) throw new Error('Keystore unavailable.');
              return stored === null
                ? { state: 'empty' as const }
                : { state: 'paired' as const, connection: stored };
            }),
          );
          mockedSave.mockImplementation((next) =>
            later(() => {
              if (unwritable.shift() === true) throw new Error('Keystore unavailable.');
              stored = next;
            }),
          );
          mockedClear.mockImplementation(() =>
            later(() => {
              if (undeletable.shift() === true) throw new Error('Keystore unavailable.');
              stored = null;
            }),
          );
          mockedForgetHeld.mockImplementation(() =>
            later(() => {
              held = [];
              return true;
            }),
          );
          mockedRefresh.mockImplementation((_baseUrl, token) =>
            later(() => importer.refresh(token)),
          );
          mockedUnlock.mockImplementation(() => {
            const approved = unlocks.shift() === true;
            return later(() => (approved ? { status: 'success' } : { status: 'failed' }));
          });

          // Mirrors AuthContext: a change that failed to write relabels the
          // pairing the screen still shows, unless another change landed since.
          const relabel = async (): Promise<void> => {
            const pairing = await settledPairing();
            if (screen !== null && currentPairing() === pairing) screenPairing = pairing;
          };
          const drop = async (pairing?: number): Promise<boolean> => {
            try {
              return await dropConnection(pairing);
            } catch {
              await relabel();
              return false;
            }
          };

          // Mirrors AuthContext: a renewal renews only the pairing the screen
          // showed when it began, and its answer is ignored once that pairing
          // was replaced. An ended renewal drops only the pairing it judged,
          // and the screen lets go only when that drop happened.
          const unlock = async (approved: boolean): Promise<void> => {
            if (screen === null) return;
            unlocks.push(approved);
            const asked = screenPairing;
            const shown = importer.sessionOf(screen);
            const outcome = await refreshConnection(asked);
            // A renewal may only hand back the pairing it was asked for. Judged
            // before the stale check, since a renewal that spent a successor's
            // token is exactly the one whose answer arrives after the change.
            if (outcome.status === 'refreshed') {
              const renewed = importer.sessionOf(outcome.connection);
              if (renewed !== shown) strays.push(renewed);
            }
            if (outcome.status === 'superseded' || currentPairing() !== asked) return;
            if (outcome.status === 'refreshed') {
              screen = outcome.connection;
              screenPairing = outcome.pairing;
            } else if (outcome.status === 'ended' && (await drop(outcome.pairing))) {
              screen = null;
              expected = null;
            }
          };

          const run = async (op: Op): Promise<void> => {
            switch (op.kind) {
              case 'unlock':
                await unlock(op.approved);
                return;
              case 'disconnect':
                if (await drop()) {
                  screen = null;
                  expected = null;
                }
                return;
              case 'connect': {
                const next = await later(() => importer.signIn(op.baseUrl));
                try {
                  await adoptConnection(next);
                } catch {
                  await relabel();
                  return;
                }
                screen = next;
                screenPairing = currentPairing();
                expected = importer.sessionOf(next);
                return;
              }
              case 'hold':
                await later(() => {
                  held.push(importer.sessionOf(stored));
                });
            }
          };

          await s.waitFor(Promise.all(ops.map(run)));

          // Read through a function: the ops reassign these inside closures,
          // which the compiler's narrowing from the declarations cannot see.
          const settled = () => ({ stored, screen, screenPairing, held });
          const end = settled();
          expect(importer.replays).toEqual([]);
          expect(strays).toEqual([]);
          expect(importer.sessionOf(end.stored)).toBe(expected);
          expect(importer.sessionOf(end.screen)).toBe(expected);
          expect(end.held.filter((owner) => owner !== expected)).toEqual([]);
          if (end.screen !== null) expect(end.screenPairing).toBe(currentPairing());
        },
      ),
      { numRuns: 1000 },
    );
  });
});

describe('the pairing number a failed change leaves', () => {
  it('is read only once a change already under way has finished writing', async () => {
    let finishSave: () => void = () => undefined;
    mockedSave.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishSave = resolve;
        }),
    );
    mockedForgetHeld.mockResolvedValue(true);
    const adopting = adoptConnection({
      baseUrl: IMPORTER_B,
      accessToken: 'access-b',
      refreshToken: 'refresh-b',
      expiresAt: NOW + TOKEN_TTL,
    });
    let read: number | null = null;
    const settled = settledPairing().then((pairing) => {
      read = pairing;
      return pairing;
    });

    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(read).toBeNull();
    finishSave();
    await adopting;

    await expect(settled).resolves.toBe(currentPairing());
  });
});
