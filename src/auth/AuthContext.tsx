/**
 * Connection state for the app: holds the active importer connection, restores
 * it from the secure store on launch, and exposes sign-in/sign-out actions.
 *
 * Screens only ever see a {@link Session} — an address and the bearer to send.
 * The refresh token stays in here and in the secure store, so no screen can
 * accidentally hand it to a request.
 */
import {
  createContext,
  type ReactElement,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { SubmissionCancelledError } from '../api/authedTypes';
import { unregisterDeviceUnattended } from '../api/deviceRegistration';
import {
  normalizeBaseUrl,
  registerDevice,
  type Session,
  setReauthHandler,
  setSessionGuard,
} from '../api/importerClient';
import { getPushToken } from '../push/pushRegistration';
import { signIn } from './appAuthFlow';
import {
  adoptConnection,
  dropConnection,
  ensureConnectionId,
  refreshConnection,
  restoreConnection,
  settledPairing,
  toSession,
} from './appSession';
import { connectionRenewal } from './connectionRenewal';
import { type Connection, migrateLegacySecrets } from './connectionStore';
import { currentPairing } from './pairingGeneration';

/** Lifecycle of the app's connection to an importer. */
export type ConnectionStatus = 'loading' | 'connected' | 'disconnected';

/** A stored connection plus the pairing generation that owns it. */
type OwnedConnection = Connection & { readonly pairing: number };

/** Connection state + actions exposed to the tree. */
export interface AuthState {
  status: ConnectionStatus;
  connection: Session | null;
  /** The pairing generation that owns the current connection. */
  pairing: number;
  /** True when the session could not be renewed and the user must act. */
  sessionExpired: boolean;
  /**
   * Why the app signed itself out, for the connect screen to explain.
   *
   * Being returned to the sign-in screen with no reason is the worst kind of
   * hidden error: the user is looking at the consequence with no way to work
   * out the cause, and the most common cause here — no screen lock, so the
   * refresh token cannot be protected — is one they can fix in a minute.
   */
  endedReason: string | null;
  /** Runs browser sign-in against the given importer address. */
  connect: (baseUrl: string) => Promise<void>;
  /** Renews the session behind a biometric prompt; null when it could not. */
  reauthenticate: () => Promise<Session | null>;
  disconnect: () => Promise<void>;
}

const AuthContext = createContext<AuthState | undefined>(undefined);

/** Starts one push request, or refuses it once its queue step has closed. */
type PushSend = <T>(start: () => Promise<T>) => Promise<T>;

/** What a queued push step may do while it holds the queue. */
interface PushStep {
  /** Whether the step still holds the queue. */
  readonly owns: () => boolean;
  /** Starts a request while the step holds the queue, and tracks it. */
  readonly send: PushSend;
}

/**
 * Best-effort push registration: mints an Expo push token and registers it with
 * the importer. Never blocks or fails connecting — push is optional.
 * @param session - The connection to register this device with.
 * @param step - Checked once the token resolves, so a dropped pairing does not
 *   reach the session guard, and again when the request starts, after the write
 *   lane, the guard and any 401 re-authentication.
 */
async function registerForPush(session: Session, step: PushStep): Promise<void> {
  try {
    const pushToken = await getPushToken();
    if (pushToken && step.owns()) {
      await registerDevice(session, pushToken, step.send);
    }
  } catch {
    // Push is best-effort; a missing permission or importer error is fine.
  }
}

/** How long one queued push step may wait before it starts its request. */
const PUSH_STEP_TIMEOUT_MS = 60_000;

/** Queues one push step behind every earlier one. */
type PushEnqueue = (work: (step: PushStep) => Promise<void>) => void;

/**
 * A FIFO of push releases and registrations.
 *
 * @returns A function that runs one step after every earlier one.
 */
function usePushQueue(): PushEnqueue {
  const chain = useRef<Promise<void>>(Promise.resolve());
  return useCallback((work) => {
    const run = (): Promise<void> => runPushStep(work);
    chain.current = chain.current.then(run, run);
  }, []);
}

/**
 * Runs one push step. The wait for a token, a write lane or a renewal is
 * bounded, and a step past the bound can no longer start a request. A request
 * already started is waited out: the importer keys devices by token alone, so
 * the next step must not race a delete or register still in flight.
 *
 * @param work - The step to run.
 */
async function runPushStep(work: (step: PushStep) => Promise<void>): Promise<void> {
  let open = true;
  const started: Promise<unknown>[] = [];
  const send: PushSend = (start) => {
    if (!open) return Promise.reject(new SubmissionCancelledError());
    const request = start();
    started.push(request);
    return request;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    work({ owns: () => open, send }).catch(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, PUSH_STEP_TIMEOUT_MS);
    }),
  ]);
  clearTimeout(timer);
  open = false;
  await Promise.allSettled(started);
}

/**
 * Tells the importer to stop pushing to this device, best effort.
 *
 * The old bearer is captured before local state is removed, so the call can
 * still authorize after the pairing is dropped. A failure is ignored: local
 * removal is authoritative, and the next successful connect registers again.
 *
 * @param session - The pairing whose token is being released.
 * @param step - The queue step the release runs in.
 */
async function releasePushToken(session: Session, step: PushStep): Promise<void> {
  try {
    const token = await getPushToken({ requestPermission: false });
    if (token) await step.send(() => unregisterDeviceUnattended(session, token));
  } catch {
    // The local disconnect or sign-in must not be held up by this.
  }
}

/**
 * Queues the push hand-over for a sign-in: the replaced pairing's release, then
 * the new pairing's registration. A reachable re-pair is Disconnect (which
 * queued its own release) followed by Connect, so `old` is set only when a
 * connect replaced a pairing that was still published. The registration starts
 * its request only while the new pairing is still the current one.
 *
 * @param enqueue - The push queue.
 * @param old - The pairing the sign-in replaced, read after it was adopted.
 * @param next - The pairing the sign-in adopted.
 */
function queuePushHandover(enqueue: PushEnqueue, old: Connection | null, next: Connection): void {
  const pairingNow = currentPairing();
  if (old) enqueue((step) => releasePushToken(toSession(old), step));
  enqueue(async (step) => {
    const owns = (): boolean => step.owns() && currentPairing() === pairingNow;
    if (!owns()) return;
    await registerForPush(toSession(next), {
      owns,
      send: (start) => (owns() ? step.send(start) : Promise.reject(new SubmissionCancelledError())),
    });
  });
}

/** The published connection, and a ref that always holds the latest one. */
interface OwnedConnectionState {
  readonly connection: OwnedConnection | null;
  /** Publishes a connection to both the tree and the ref. */
  readonly publish: (next: OwnedConnection | null) => void;
  /** Reads the latest published connection, not the one a callback closed over. */
  readonly latest: () => OwnedConnection | null;
}

/**
 * Holds the connection in state and mirrors it in a ref. An action that awaits
 * storage or a browser sign-in reads the ref afterwards, so it releases the
 * pairing as it is then, with the bearer a renewal may have rotated meanwhile,
 * and a pairing another action already released is not released twice.
 *
 * @returns The connection, its publisher and its latest-value reader.
 */
function useOwnedConnection(): OwnedConnectionState {
  const [connection, setConnection] = useState<OwnedConnection | null>(null);
  const ref = useRef<OwnedConnection | null>(null);
  const publish = useCallback((next: OwnedConnection | null) => {
    ref.current = next;
    setConnection(next);
  }, []);
  const latest = useCallback(() => ref.current, []);
  return { connection, publish, latest };
}

/** A renewal under way and the pairing generation it renews. */
interface Renewal {
  readonly pairing: number;
  readonly result: Promise<Session | null>;
}

/**
 * Joins the renewal already under way for a pairing, or starts one for it.
 *
 * Requests from one pairing share a single prompt. A renewal for an earlier
 * pairing can still be running after a re-pair; the current pairing does not
 * take that renewal's answer, but it waits for it to finish first so the user
 * is never shown two prompts at once. Generations only grow, so a request from
 * a pairing older than the running renewal's has nothing left to renew and
 * leaves the slot alone.
 * @param slot - Holds the renewal under way, if any.
 * @param pairing - The pairing generation to renew.
 * @param start - Starts a renewal for that pairing.
 * @returns The renewed session, or null when the pairing was not renewed.
 */
function joinRenewal(
  slot: { current: Renewal | null },
  pairing: number,
  start: (pairing: number) => Promise<Session | null>,
): Promise<Session | null> {
  const running = slot.current;
  if (running?.pairing === pairing) {
    return running.result;
  }
  if (running !== null && pairing < running.pairing) {
    return Promise.resolve(null);
  }
  const before = running ? running.result.catch(() => null) : Promise.resolve(null);
  const result: Promise<Session | null> = before
    .then(() => start(pairing))
    .finally(() => {
      if (slot.current?.result === result) {
        slot.current = null;
      }
    });
  slot.current = { pairing, result };
  return result;
}

/**
 * Waits for a pairing change, settling the screen before reporting a failure.
 * @param change - The sign-in or Disconnect under way.
 * @param settle - Brings the screen in line with what the failure left.
 * @returns What the change returned.
 */
async function settleOnFailure<T>(change: Promise<T>, settle: () => Promise<void>): Promise<T> {
  try {
    return await change;
  } catch (error: unknown) {
    await settle();
    throw error;
  }
}

/**
 * Removes the secrets an older version left behind, without letting a failed
 * delete hide a connection that is still perfectly good.
 */
async function cleanUpLegacySecrets(): Promise<void> {
  try {
    await migrateLegacySecrets();
  } catch {
    // Best-effort: the v1 keys are unusable either way, and refusing to load
    // the current connection over them would send a signed-in user back to the
    // browser for nothing.
  }
}

/**
 * Provides connection state + actions, restoring any saved connection on mount.
 * @param props - Children to render inside the provider.
 * @returns The provider element.
 */
export function AuthProvider({ children }: Readonly<{ children: ReactNode }>): ReactElement {
  const [status, setStatus] = useState<ConnectionStatus>('loading');
  const { connection, publish, latest } = useOwnedConnection();
  const [sessionExpired, setSessionExpired] = useState(false);
  const [endedReason, setEndedReason] = useState<string | null>(null);
  const inFlight = useRef<Renewal | null>(null);
  const enqueuePush = usePushQueue();

  useEffect(() => {
    cleanUpLegacySecrets()
      .then(restoreConnection)
      .then((saved) => {
        publish(saved ? { ...saved, pairing: currentPairing() } : null);
        setStatus(saved ? 'connected' : 'disconnected');
      })
      .catch(() => {
        setStatus('disconnected');
      });
  }, [publish]);

  // A sign-in or Disconnect that failed to write has still changed the pairing
  // number, so the pairing the screen keeps takes the number it now answers to,
  // or no renewal would accept it again. A change that landed since owns the
  // screen, and a pairing the screen had already let go of stays gone.
  const relabel = useCallback(async () => {
    const pairing = await settledPairing();
    const shown = latest();
    if (shown !== null && currentPairing() === pairing) publish({ ...shown, pairing });
  }, [latest, publish]);

  const forget = useCallback(
    async (reason?: string, pairing?: number) => {
      // An ended renewal passes the pairing it judged, so a sign-in that landed
      // after it is not removed; Disconnect passes none and always removes. The
      // drop also forgets the messages held for the pairing it removes.
      if (!(await settleOnFailure(dropConnection(pairing), relabel))) return;
      const old = latest();
      publish(null);
      if (old) enqueuePush((step) => releasePushToken(toSession(old), step));
      setSessionExpired(false);
      setEndedReason(reason ?? null);
      setStatus('disconnected');
    },
    [latest, publish, enqueuePush, relabel],
  );

  const connect = useCallback(
    async (baseUrl: string) => {
      // A cancelled or failed sign-in must leave the old registration alone.
      const tokens = await signIn(baseUrl);
      const next: Connection = ensureConnectionId({
        baseUrl: normalizeBaseUrl(baseUrl),
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresAt: tokens.expiresAt,
      });
      await settleOnFailure(adoptConnection(next), relabel);
      const old = latest();
      publish({ ...next, pairing: currentPairing() });
      setSessionExpired(false);
      setEndedReason(null);
      setStatus('connected');
      queuePushHandover(enqueuePush, old, next);
    },
    [latest, publish, enqueuePush, relabel],
  );

  const renew = useCallback(
    async (expected: number): Promise<Session | null> => {
      const outcome = await refreshConnection(expected);
      // A sign-in or Disconnect can land before or after the renewal answers.
      // Its answer then belongs to a pairing the screen no longer shows, so it
      // must not publish, expire or drop the one that replaced it.
      if (outcome.status === 'superseded' || currentPairing() !== expected) {
        return null;
      }
      if (outcome.status === 'refreshed') {
        publish({ ...outcome.connection, pairing: outcome.pairing });
        setSessionExpired(false);
        return toSession(outcome.connection);
      }
      if (outcome.status === 'ended') {
        await forget(outcome.message, outcome.pairing);
        return null;
      }
      setSessionExpired(true);
      return null;
    },
    [publish, forget],
  );

  const reauthenticate = useCallback(
    (): Promise<Session | null> =>
      connection ? joinRenewal(inFlight, connection.pairing, renew) : Promise.resolve(null),
    [connection, renew],
  );

  useEffect(() => {
    const { guard, reauth } = connectionRenewal(connection, reauthenticate);
    setReauthHandler(reauth);
    setSessionGuard(guard);
    return () => {
      setReauthHandler(null);
      setSessionGuard(null);
    };
  }, [connection, reauthenticate]);

  const session = useMemo(() => (connection ? toSession(connection) : null), [connection]);

  // Wrapped so a caller cannot pass a reason: the user tapping Disconnect knows
  // why they are back at the sign-in screen.
  const disconnect = useCallback(() => forget(), [forget]);

  const value = useMemo<AuthState>(
    () => ({
      status,
      connection: session,
      pairing: connection?.pairing ?? currentPairing(),
      sessionExpired,
      endedReason,
      connect,
      reauthenticate,
      disconnect,
    }),
    [status, session, connection, sessionExpired, endedReason, connect, reauthenticate, disconnect],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

/**
 * Accesses connection state.
 * @returns The current auth state.
 * @throws Error when used outside an {@link AuthProvider}.
 */
export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return ctx;
}
