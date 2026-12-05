import {
  normalizeBaseUrl,
  type ReauthHandler,
  type Session,
  type SessionGuard,
} from '../api/importerClient';
import { sameSessionOrigin } from '../api/session';
import { isExpiring, toSession } from './appSession';
import type { Connection } from './connectionStore';

/** The client's renewal hooks for the connection on screen. */
export interface ConnectionRenewal {
  readonly guard: SessionGuard;
  readonly reauth: ReauthHandler;
}

/**
 * Builds the session guard and re-auth handler for the connection on screen.
 *
 * Both renew only a request prepared for that connection. A request still
 * holding an earlier pairing's session, started before a Disconnect and a new
 * sign-in, passes through unrenewed: its 401 must not raise a biometric prompt
 * for the new pairing, or mark that pairing's session expired when the user
 * dismisses one.
 * @param connection - The connection on screen, or null when signed out.
 * @param reauthenticate - Renews that connection.
 * @returns The guard and re-auth handler to install.
 */
export function connectionRenewal(
  connection: Connection | null,
  reauthenticate: () => Promise<Session | null>,
): ConnectionRenewal {
  const current = connection === null ? null : toSession(connection);
  const owns = (active: Session): boolean =>
    current !== null && sameSessionOrigin(active, current, normalizeBaseUrl);
  return {
    guard: async (active) =>
      connection !== null && owns(active) && isExpiring(connection)
        ? ((await reauthenticate()) ?? active)
        : active,
    reauth: (refused) => (owns(refused) ? reauthenticate() : Promise.resolve(null)),
  };
}
