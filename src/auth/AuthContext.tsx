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
  isExpiring,
  refreshConnection,
  restoreConnection,
  toSession,
} from './appSession';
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

/**
 * Best-effort push registration: mints an Expo push token and registers it with
 * the importer. Never blocks or fails connecting — push is optional.
 * @param session - The connection to register this device with.
 * @param isCurrent - Re-checked after the token resolves, before the POST.
 */
async function registerForPush(
  session: Session,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  try {
    const pushToken = await getPushToken();
    // The token fetch can outlive the pairing that asked for it; do not
    // register it for a device the user has already disconnected or replaced.
    if (pushToken && isCurrent()) {
      await registerDevice(session, pushToken);
    }
  } catch {
    // Silent on purpose, and safe to be: push only makes an OTP prompt arrive
    // sooner. The watcher polls regardless, so a failure here costs latency
    // rather than the prompt itself, and reporting it during sign-in would
    // describe a problem the user cannot act on.
  }
}

/** How long one push release or registration may hold the FIFO chain. */
const PUSH_CHAIN_TIMEOUT_MS = 60_000;

/**
 * Runs one push operation, but never waits forever for it.
 *
 * A hung token fetch or registration must not stop every later release and
 * registration; the operation is left to settle on its own and the chain moves
 * on. The timer is cleared when the operation wins.
 *
 * @param work - The release or registration.
 * @returns Once the work or the bound settles.
 */
/**
 * A FIFO of push releases and registrations with a generation per enqueue.
 *
 * @returns A function that runs one operation after every earlier one.
 */
function usePushQueue(): (work: (isCurrent: () => boolean) => Promise<void>) => void {
  const queue = useRef<{ chain: Promise<void>; next: number; running: number }>({
    chain: Promise.resolve(),
    next: 0,
    running: 0,
  });
  return useCallback((work) => {
    const generation = ++queue.current.next;
    const isCurrent = (): boolean => generation === queue.current.running;
    const run = (): Promise<void> => {
      queue.current.running = generation;
      return boundedPush(() => work(isCurrent));
    };
    queue.current.chain = queue.current.chain.then(run, run);
  }, []);
}

async function boundedPush(work: () => Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      work().catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, PUSH_CHAIN_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Tells the importer to stop pushing to this device, best effort.
 *
 * The old bearer is captured before local state is removed, so the call can
 * still authorize after the pairing is dropped. A failure is ignored: local
 * removal is authoritative, and the next successful connect registers again.
 * The importer's device list is keyed by token alone, not by session, so a
 * release that lands after a newer registration must be ordered by the caller.
 *
 * @param session - The pairing whose token is being released.
 * @param isCurrent - Re-checked after the token resolves.
 */
async function releasePushToken(
  session: Session | null,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  if (!session) return;
  try {
    const token = await getPushToken({ requestPermission: false });
    // An operation abandoned past the FIFO bound must not delete the token a
    // newer pairing has already registered.
    if (token && isCurrent()) await unregisterDeviceUnattended(session, token);
  } catch {
    // The local disconnect or sign-in must not be held up by this.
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
  const [connection, setConnection] = useState<OwnedConnection | null>(null);
  const [sessionExpired, setSessionExpired] = useState(false);
  const [endedReason, setEndedReason] = useState<string | null>(null);
  const inFlight = useRef<Promise<Session | null> | null>(null);
  const enqueuePush = usePushQueue();

  useEffect(() => {
    cleanUpLegacySecrets()
      .then(restoreConnection)
      .then((saved) => {
        setConnection(saved ? { ...saved, pairing: currentPairing() } : null);
        setStatus(saved ? 'connected' : 'disconnected');
      })
      .catch(() => {
        setStatus('disconnected');
      });
  }, []);

  const forget = useCallback(
    async (reason?: string, pairing?: number) => {
      // An ended renewal passes the pairing it judged, so a sign-in that landed
      // after it is not removed; Disconnect passes none and always removes. The
      // drop also forgets the messages held for the pairing it removes.
      const old = connection ? toSession(connection) : null;
      if (!(await dropConnection(pairing))) return;
      if (old) enqueuePush((isCurrent) => releasePushToken(old, isCurrent));
      setConnection(null);
      setSessionExpired(false);
      setEndedReason(reason ?? null);
      setStatus('disconnected');
    },
    [connection, enqueuePush],
  );

  const connect = useCallback(
    async (baseUrl: string) => {
      const old = connection ? toSession(connection) : null;
      // A cancelled or failed sign-in must leave the old registration alone.
      const tokens = await signIn(baseUrl);
      const next: Connection = ensureConnectionId({
        baseUrl: normalizeBaseUrl(baseUrl),
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresAt: tokens.expiresAt,
      });
      await adoptConnection(next);
      setConnection({ ...next, pairing: currentPairing() });
      setSessionExpired(false);
      setEndedReason(null);
      setStatus('connected');
      // A reachable re-pair is Disconnect (which queued its release) followed
      // by Connect; a connect from a still-connected state also releases here.
      // The registration is queued after every earlier release, and skipped if
      // another pairing has taken over by the time it runs.
      const pairingNow = currentPairing();
      enqueuePush(async (isCurrent) => {
        if (old) await releasePushToken(old, isCurrent);
        if (!isCurrent() || currentPairing() !== pairingNow) return;
        await registerForPush(toSession(next), isCurrent);
      });
    },
    [connection, enqueuePush],
  );

  const renew = useCallback(async (): Promise<Session | null> => {
    if (!connection) {
      return null;
    }
    const outcome = await refreshConnection();
    if (outcome.status === 'refreshed') {
      // A sign-in can land while the prompt is up; publish only its pairing.
      if (outcome.pairing !== currentPairing()) {
        return null;
      }
      setConnection({ ...outcome.connection, pairing: outcome.pairing });
      setSessionExpired(false);
      return toSession(outcome.connection);
    }
    if (outcome.status === 'ended') {
      await forget(outcome.message, outcome.pairing);
      return null;
    }
    setSessionExpired(true);
    return null;
  }, [connection, forget]);

  const reauthenticate = useCallback((): Promise<Session | null> => {
    inFlight.current ??= renew().finally(() => {
      inFlight.current = null;
    });
    return inFlight.current;
  }, [renew]);

  useEffect(() => {
    const guard = async (active: Session): Promise<Session> => {
      if (!connection || !isExpiring(connection)) {
        return active;
      }
      return (await reauthenticate()) ?? active;
    };
    setReauthHandler(reauthenticate);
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
