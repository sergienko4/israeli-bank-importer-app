/**
 * What the app does with a connection between sign-ins.
 *
 * Access tokens last minutes, refresh tokens last weeks. The rules here decide
 * when to spend a refresh token and what a failure means, and they are kept
 * apart from React so they can be reasoned about — and tested — without a
 * component around them.
 */
import { randomUUID } from 'expo-crypto';

import { refreshTokens, SessionEndedError } from '../api/appTokens';
import type { Session } from '../api/importerClient';
import { answerInTime } from '../api/timedFetch';
import { authenticateBiometric } from '../lib/biometrics';
import { closeAutoReadWindow } from '../lib/otpAutoReadWindow';
import { clearOtpChannel, markOtpChannelStale } from '../lib/otpChannelStore';
import { applyStashGate, forgetHeldMessages, keepStashGateClosed } from '../lib/otpStashGate';
import {
  clearConnection,
  type Connection,
  readConnection,
  saveConnection,
  type StoredConnection,
} from './connectionStore';
import { changePairing, currentPairing } from './pairingGeneration';
import { type HoldLock, withRefreshLock } from './refreshLock';
import { processLedger } from './tokenLedger';

/**
 * How long before expiry a token is refreshed rather than used.
 *
 * Two minutes covers a slow request that starts just before the deadline and
 * arrives just after it, which would otherwise fail with a 401 the user sees.
 */
export const REFRESH_MARGIN_MS = 120_000;

/** Why a renewal ended the connection when the device had already been unpaired. */
export const NO_LONGER_PAIRED = 'This device was disconnected. Connect again to continue.';

/** Why a renewal stopped when the saved pairing could not be read. */
export const STORAGE_UNREADABLE = 'Could not read the saved connection. Try again.';

/** Why a renewal ended the connection when the saved pairing was damaged. */
export const STORAGE_DAMAGED = 'The saved connection is damaged. Connect again to continue.';

/** Stands for a store that could not be read, apart from one that holds nothing. */
const UNREADABLE = Symbol('unreadable');

/**
 * What happened when the app tried to renew a connection.
 *
 * An ended renewal also says which sign-in it judged, counted from the start of
 * this process. It reaches the screen only after it returns, and a sign-in that
 * was already waiting on the refresh lock can save a new pairing in that gap;
 * handing `pairing` back to {@link dropConnection} lets the drop tell the two
 * apart. A refreshed renewal carries the pairing it read under the lock, so the
 * screen never publishes a renewed connection with an older generation.
 *
 * A superseded renewal found that the pairing it was asked to renew had been
 * replaced or removed, so it spent nothing and has nothing to report: the
 * outcome belongs to a pairing the screen no longer shows.
 */
export type RefreshOutcome =
  | { status: 'refreshed'; connection: Connection; pairing: number }
  | { status: 'declined'; message: string }
  | { status: 'ended'; message: string; pairing: number }
  | { status: 'superseded' };

/** The answer for a renewal whose pairing was replaced before it could act. */
const SUPERSEDED: RefreshOutcome = { status: 'superseded' };

/** Sign-ins adopted in this process; changed only under the refresh lock. */
let signIns = 0;

/**
 * Narrows a stored connection to what the API client needs.
 * @param connection - The stored connection.
 * @returns The session used to authorize requests.
 */
export function toSession(connection: Connection): Session {
  const session = { baseUrl: connection.baseUrl, token: connection.accessToken };
  return connection.connectionId === undefined || connection.connectionId === ''
    ? session
    : { ...session, connectionId: connection.connectionId };
}

/**
 * Gives a connection a stable identity, minting one for an older entry.
 *
 * The id lets persisted work name the pairing it belongs to without relying on
 * the in-memory pairing counter, which resets on every process start.
 * @param connection - The stored or newly issued connection.
 * @returns The same connection with an id.
 */
export function ensureConnectionId(connection: Connection): Connection {
  return connection.connectionId === undefined || connection.connectionId === ''
    ? { ...connection, connectionId: randomUUID() }
    : connection;
}

/**
 * Reports whether the access token is close enough to expiry to renew it.
 * @param connection - The stored connection.
 * @param now - Current time in epoch milliseconds.
 * @returns True when the token should be refreshed before the next request.
 */
export function isExpiring(connection: Connection, now: number = Date.now()): boolean {
  return connection.expiresAt - now < REFRESH_MARGIN_MS;
}

/**
 * Decides whether a refresh failure is worth retrying.
 *
 * A revoked, replayed, or expired refresh token is terminal and arrives as its
 * own type. Everything else — a dropped connection, a rate limit, a portal
 * restarting — is worth another attempt later, and must not sign the user out.
 * @param error - The failure the refresh call raised.
 * @returns `ended` when the session is gone for good, `declined` otherwise.
 */
function endedBy(error: unknown): 'ended' | 'declined' {
  return error instanceof SessionEndedError ? 'ended' : 'declined';
}

/**
 * Renews the stored connection behind a biometric prompt.
 *
 * The prompt is fail-closed: only an explicit success spends the refresh token,
 * so a phone picked up by someone else cannot quietly reach the importer.
 *
 * A device with no biometrics enrolled cannot protect a long-lived token at
 * all, so that case ends the connection instead of silently using it — the same
 * stance the previous version took with the stored password.
 *
 * It renews only the pairing the caller names. A sign-in or Disconnect can
 * replace that pairing before the prompt, while it is up, or while this renewal
 * waits for the refresh lock; each of those answers as superseded and spends
 * nothing, because the token in storage then belongs to a pairing the caller
 * never asked about. Within that pairing it renews what storage holds, not the
 * screen's copy, since the background may have rotated the pair meanwhile.
 * @param expected - The pairing generation the caller wants renewed.
 * @returns What happened, including the renewed connection on success.
 */
export async function refreshConnection(expected: number): Promise<RefreshOutcome> {
  if (currentPairing() !== expected) {
    return SUPERSEDED;
  }
  const pairing = signIns;
  const unlock = await authenticateBiometric('Unlock to reconnect to your importer');
  if (currentPairing() !== expected) {
    return SUPERSEDED;
  }
  if (unlock.status === 'unsupported') {
    return { status: 'ended', message: 'Set up a screen lock to stay signed in.', pairing };
  }
  if (unlock.status !== 'success') {
    return { status: 'declined', message: 'Unlock to reconnect to your importer.' };
  }
  return withRefreshLock(async (hold) => renewLatest(hold, expected));
}

/**
 * Reads the pair to renew from storage rather than from the screen's copy.
 *
 * The background capture renews on its own and saves the pair it was issued,
 * which retires the refresh token the screen loaded at launch, and a sign-in
 * may have replaced the whole pairing, so the stored pair wins. An empty store
 * means the device was unpaired while this renewal waited, and renewing would
 * quietly pair it again.
 *
 * A store that cannot be read is reported as such rather than answered with the
 * screen's copy, which may belong to a pairing that was since replaced.
 * @returns What storage holds, or {@link UNREADABLE} when it could not be read.
 */
async function latestStored(): Promise<StoredConnection | typeof UNREADABLE> {
  try {
    return await readConnection();
  } catch {
    return UNREADABLE;
  }
}

/**
 * Spends the live refresh token and saves the pair it buys.
 *
 * Storage can lag behind when a save failed after the portal had rotated, so
 * the process ledger decides which of this process's pairs is still live.
 *
 * The caller is answered on the usual deadline, but a reply that arrives later
 * is still recorded and saved under the lock: the portal retired the presented
 * token on accepting it, so that reply holds the only live one.
 *
 * Unreadable storage declines without spending anything: the user can retry,
 * whereas a token spent from the wrong pairing cannot be taken back. A damaged
 * entry ends the pairing instead, as launch already treats it: retrying reads
 * the same entry again, so only connecting again can repair it.
 * @param hold - Keeps the lock until a late reply has been kept.
 * @param expected - The pairing generation the caller wants renewed.
 * @returns What happened, including the renewed connection on success.
 */
async function renewLatest(hold: HoldLock, expected: number): Promise<RefreshOutcome> {
  // Read under the same lock as every pairing change, so a pairing replaced
  // while this renewal waited is caught before its successor's token is spent.
  if (currentPairing() !== expected) {
    return SUPERSEDED;
  }
  const pairing = signIns;
  const stored = await latestStored();
  if (stored === UNREADABLE) {
    return { status: 'declined', message: STORAGE_UNREADABLE };
  }
  if (stored.state !== 'paired') {
    const message = stored.state === 'empty' ? NO_LONGER_PAIRED : STORAGE_DAMAGED;
    return { status: 'ended', message, pairing };
  }
  const legacy = stored.connection.connectionId === undefined;
  const renewal = renewFrom(processLedger.current(stored.connection), legacy);
  hold(renewal);
  try {
    return { status: 'refreshed', connection: await answerInTime(renewal), pairing: expected };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Could not reconnect. Try again.';
    return endedBy(error) === 'ended'
      ? { status: 'ended', message, pairing }
      : { status: 'declined', message };
  }
}

/**
 * Presents a refresh token, then records and saves the pair it buys.
 *
 * A pair stored before connection ids existed gets its id in storage only once
 * the held messages it cannot attribute are confirmed gone, the rule a restore
 * follows. The rotated tokens are saved either way, because the presented one
 * is already spent.
 * @param current - The pair whose refresh token is live.
 * @param legacy - Whether storage holds the pair without an id.
 * @returns The renewed pair.
 */
async function renewFrom(current: Connection, legacy: boolean): Promise<Connection> {
  const tokens = await refreshTokens(current.baseUrl, current.refreshToken);
  const next = ensureConnectionId({
    baseUrl: current.baseUrl,
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    expiresAt: tokens.expiresAt,
    connectionId: current.connectionId,
  });
  processLedger.record(current, next);
  const cleared = !legacy || (await forgetHeldMessages());
  try {
    await saveConnection(cleared ? next : { ...next, connectionId: undefined });
  } catch {
    // The old refresh token is already spent, so a failed write must not be
    // reported as a refusal: the caller keeps the rotated pair for this run
    // rather than replaying a token the portal has retired.
    return next;
  }
  // Holding stayed closed while the pairing had no stored id, and no restore
  // looks at it again once it has one. Not awaited: the caller's wait for the
  // renewal is bounded, and the gate settles every failure itself.
  if (legacy && cleared) void applyStashGate();
  return next;
}

/**
 * Loads the stored pairing and gives a legacy entry its stable id.
 *
 * Runs under the refresh lock and re-reads, so the foreground and a headless
 * task cannot mint two different ids for one legacy connection.
 * @returns The stored connection with an id, or null when unpaired.
 */
export async function restoreConnection(): Promise<Connection | null> {
  return withRefreshLock(async () => {
    const stored = await readConnection();
    if (stored.state !== 'paired') {
      return null;
    }
    if (stored.connection.connectionId !== undefined) {
      return stored.connection;
    }
    // An earlier restore or background load in this process may have minted an
    // id it could not save. Reuse it rather than mint a second one, with the
    // live refresh token so a save cannot persist one a renewal since retired.
    // The access token and expiry stay the stored ones: the process ledger may
    // hold a bearer a background renewal kept from storage, and handing it to
    // the screen would skip the unlock.
    const head = processLedger.current(stored.connection);
    const known = head.connectionId;
    const connection =
      known === undefined
        ? ensureConnectionId(stored.connection)
        : { ...stored.connection, connectionId: known, refreshToken: head.refreshToken };
    if (known === undefined) {
      // Share the minted id with background work before the write, so a
      // failed write cannot leave the foreground and a headless task using two
      // ids for one pairing. Until a later launch saves it, the id lives only
      // here.
      processLedger.record(stored.connection, connection);
    }
    await storeMigratedId(connection);
    // Re-open holding now that the pairing has an id; startup ran before the
    // mint and could only leave the native flag closed. Not awaited: a stalled
    // preference read must not hold this lock, and the gate settles every
    // failure itself.
    void applyStashGate();
    return connection;
  });
}

/**
 * Stores the id a legacy pairing was given, once the held messages it cannot
 * attribute are gone.
 *
 * The messages were captured before the pairing had an id, so nothing can
 * attribute them to it. Dropping them costs a code the user can type. A stored
 * id skips this step on every later launch, so the id is stored only once the
 * stash confirms it is empty: a clear that failed, or a process that died in
 * between, then clears again next time instead of keeping messages it never
 * attributed. An id reused from the process ledger is checked the same way,
 * since the restore or background load that recorded it may not have cleared.
 *
 * Neither failure signs the user out: the id is used for this run, a later
 * restore in this process tries again, and a restart mints a new one.
 * @param connection - The pairing with the id it was given.
 */
async function storeMigratedId(connection: Connection): Promise<void> {
  if (!(await forgetHeldMessages())) return;
  try {
    await saveConnection(connection);
  } catch {
    // A failed write must not send a signed-in user back to the browser.
  }
}

/**
 * Clears what a replaced or removed pairing left behind, and closes the gate.
 *
 * The gate is forced off even when the channel key cannot be deleted: the key
 * still names the old importer, and a later store read must not re-arm capture
 * from it. A failed delete also marks the cached channel stale, so an unforced
 * gate application stays closed until a new channel is published.
 *
 * A failed channel delete or window close is swallowed. Once a sign-in or a
 * removal has gone through, reporting it would leave the screen disagreeing
 * with storage; when the removal itself failed, its own error is the one the
 * caller sees, and the steps after a failed one here must still run.
 *
 * The close fails only when the native context has gone, and the native half
 * of the forced gate below then fails with it: the window was shut natively, if
 * at all, by the forced gate before the pairing write. Both calls here still
 * stop any window sync in flight in JavaScript from opening it again.
 */
async function clearPairingArtifacts(): Promise<void> {
  try {
    closeAutoReadWindow();
  } catch {
    // Carry on: the steps below are what keep the old codes from being sent.
  }
  await forgetHeldMessages();
  try {
    await clearOtpChannel();
  } catch {
    markOtpChannelStale();
  } finally {
    await applyStashGate(true);
  }
}

/**
 * Stores the pair a new sign-in was issued, replacing whatever was paired.
 *
 * Runs under the refresh lock, so a background renewal of the old pairing that
 * is still in flight cannot save over the new one when it finishes.
 *
 * Held messages are forgotten once the new pair is stored, still under the
 * lock: they were captured for the pairing this replaces, and work that queued
 * on the lock behind the sign-in would otherwise spend them against the new
 * one. Clearing only before the save would let a code held in between survive.
 * Holding is also closed before the save: the native flag write empties the
 * stash and stops the receiver adding to it at once. Android reaches disk with
 * it shortly after, so only a process killed inside that gap can keep the old
 * flag and messages; the cached channel then still names the old pairing,
 * which the channel store refuses for the new one, so nothing held is sent
 * until the new importer confirms the app collects its codes. A save that
 * then fails has cost a code the user can type.
 *
 * The pairing number changes first, before anything is written, so a
 * background send already past every other check refuses to go out over the
 * session this replaces. A save that then fails costs at most a refused send.
 *
 * The gate stays closed until the clean-up is done: a switch or channel sync
 * that starts in between would read the outgoing pairing's channel and could
 * re-open holding beside a pairing that never allowed it.
 * @param connection - The address and tokens the sign-in produced.
 */
export async function adoptConnection(connection: Connection): Promise<void> {
  await withRefreshLock(() =>
    keepStashGateClosed(async () => {
      changePairing();
      await applyStashGate(true);
      await saveConnection(ensureConnectionId(connection));
      processLedger.forget();
      signIns += 1;
      await clearPairingArtifacts();
    }),
  );
}

/**
 * Removes the stored pairing, and the messages held for it.
 *
 * Runs under the refresh lock, so a renewal that is still in flight cannot save
 * the pairing back after the user removed it, and nothing queued behind the
 * drop can spend a code held for the pairing it removed.
 *
 * A drop that spares a newer sign-in leaves held messages alone: that sign-in
 * already forgot the old pairing's, so what is held now is its own. It leaves
 * the pairing number alone too, for the same reason. A drop that goes ahead
 * keeps the gate closed until its clean-up is done, as a sign-in does.
 * @param pairing - The sign-in an ended renewal judged. When given, a pairing
 *   adopted since then is left alone; the user tapping Disconnect omits it.
 * @returns Whether the pairing was removed.
 */
export async function dropConnection(pairing?: number): Promise<boolean> {
  return withRefreshLock(async () => {
    if (pairing !== undefined && pairing !== signIns) return false;
    return keepStashGateClosed(async () => {
      changePairing();
      // Closed before the delete, as on sign-in: the receiver stops holding for
      // a pairing that is going before storage stops naming it.
      await applyStashGate(true);
      try {
        await clearConnection();
        // Only once storage stops naming the pairing: a failed delete leaves it
        // stored, and the ledger may hold its only live refresh token.
        processLedger.forget();
      } finally {
        // The pairing is going, whether the user tapped Disconnect or a renewal
        // ended it, so even a failed delete must not leave what it held armed or
        // on offer.
        await clearPairingArtifacts();
      }
      return true;
    });
  });
}

/**
 * Reads the pairing number once every pairing change queued before it is done.
 *
 * A sign-in or Disconnect changes the number before it writes, so when the
 * write fails, the pairing the screen still shows carries a number no renewal
 * accepts any more; the screen relabels it with this one. Read under the
 * refresh lock, it is the number of what storage holds now: a change already
 * running finishes first, and none starts until it is read.
 *
 * Only the number is read. A renewal renews what storage holds, never the
 * screen's copy, so the next one judges what the failed write left, and ends
 * the pairing if storage no longer names it. A renewal that began before the
 * change still carries the old number, and stays refused.
 * @returns The pairing number storage now answers to.
 */
export function settledPairing(): Promise<number> {
  return withRefreshLock(() => Promise.resolve(currentPairing()));
}
