/**
 * Keeps the native auto-read window in step with what the importer is waiting
 * for.
 *
 * The Android receiver runs whether or not the app does, so it cannot ask the
 * app whether a code is expected — it reads a deadline the app has already
 * written to disk. This module owns that deadline: while a request is
 * outstanding the window is open, and the moment none is, it is shut.
 *
 * A deadline rather than a flag is deliberate. If the app is killed between
 * opening and closing, an unexpired deadline still lapses on its own; a boolean
 * would stay set and leave the receiver examining messages indefinitely.
 */
import OtpSmsConsentModule from '../../modules/otp-sms-consent/src/OtpSmsConsentModule';
import type { PendingOtpRequest } from '../api/otp';
import { currentPairing } from '../auth/pairingGeneration';
import { loadBackgroundCaptureHoldAllowed } from './otpBackgroundGate';
import { MAX_EXPECTATION_MS } from './otpExpectedWindow';
import { pairingChangeUnderway } from './otpPairingHold';

/**
 * Counts calls so a slow one can tell it has been overtaken.
 *
 * Module state on purpose: the window is a single piece of device state, and
 * every caller is writing that same one.
 */
let generation = 0;

/**
 * The pairing whose session read the requests a window is opened for.
 *
 * Named by the caller rather than read from storage: by the time a poll lands,
 * the stored pairing can already be a newer one, and its id would bind the old
 * pairing's requests to messages the new one is waiting for.
 */
export interface WindowOwner {
  /** The stored pairing id native capture tags each held message with. */
  readonly connectionId: string;
  /** The pairing number in force when the session was read. */
  readonly pairing: number;
}

/**
 * The moment after which arriving messages should be ignored again.
 *
 * Unlike {@link pickExpectation}, which chooses the single request a captured
 * code answers, this takes the latest close among the requests that are still
 * answerable: the window has to stay open as long as any request could still be
 * satisfied. A request closes ten minutes after it was raised, or at its
 * deadline when that is sooner, so the native window cannot outlive the
 * JavaScript one by following a long importer deadline from poll to poll.
 *
 * @param pending - Requests the importer reports as awaiting a code.
 * @param now - Current time in epoch milliseconds.
 * @returns The deadline in epoch milliseconds, or `null` to close the window.
 */
export function autoReadWindowDeadline(
  pending: readonly PendingOtpRequest[],
  now: number,
): number | null {
  return pending.reduce<number | null>((best, request) => {
    if (
      !Number.isFinite(request.createdAt) ||
      !Number.isFinite(request.deadline) ||
      request.createdAt > now ||
      request.deadline <= now
    ) {
      return best;
    }
    const closes = Math.min(request.deadline, request.createdAt + MAX_EXPECTATION_MS);
    if (closes <= now) return best;
    return best === null || closes > best ? closes : best;
  }, null);
}

/**
 * Closes the native window immediately, even if no request was ever read.
 *
 * A pairing change forgets the messages held for the old one, so the window it
 * opened must close in the same step rather than wait for the next poll.
 *
 * @returns Nothing.
 */
export function closeAutoReadWindow(): void {
  supersedeAutoReadWindow();
  OtpSmsConsentModule?.closeAutoReadWindow();
}

/**
 * Makes every window sync still reading the switches give up without opening.
 *
 * Turning capture off natively shuts the window in the same call. A poll that
 * read the switches before that could otherwise open it again, and messages
 * would reach JavaScript after the user said no until the next poll.
 */
export function supersedeAutoReadWindow(): void {
  generation += 1;
}

/**
 * Writes the current window where the native receiver will find it.
 *
 * Does nothing on a build or platform without the native module, which is the
 * ordinary case: the default build has no receiver to gate.
 *
 * Only opening is gated on the user's switches. Closing is always allowed, so
 * a preference turned off mid-window is acted on by the next poll rather than
 * waiting for the deadline to lapse.
 *
 * Reading the switches means an open can land after a later call has already
 * shut the window — the poll and the screen teardown both call this. The newest
 * call therefore wins: an older one that was still reading gives up rather than
 * reopening a window nobody is watching any more. Nor does a call open it
 * while a pairing change is under way, or once one has replaced the pairing
 * that read these requests: the switches and the requests may both be the
 * outgoing pairing's.
 *
 * @param pending - Requests the importer reports as awaiting a code.
 * @param owner - The pairing whose session read them. None, or one without an
 *   id, closes the window, because a message it captured could not be
 *   attributed.
 * @param now - Current time in epoch milliseconds.
 */
export async function syncAutoReadWindow(
  pending: readonly PendingOtpRequest[],
  owner: WindowOwner | null,
  now: number = Date.now(),
): Promise<void> {
  generation += 1;
  const mine = generation;
  const deadline = autoReadWindowDeadline(pending, now);
  if (deadline === null || owner === null || owner.connectionId === '') {
    closeAutoReadWindow();
    return;
  }
  const allowed = await loadBackgroundCaptureHoldAllowed();
  // A close that waited for storage must not override a newer open.
  if (mine !== generation) return;
  if (!allowed || !ownsCurrentPairing(owner)) {
    closeAutoReadWindow();
    return;
  }
  openAutoReadWindow(deadline, owner.connectionId);
}

/**
 * Whether the pairing that read the requests is still the one in force.
 *
 * @param owner - The pairing whose session read the requests.
 * @returns False while a pairing change is under way or once one replaced it.
 */
function ownsCurrentPairing(owner: WindowOwner): boolean {
  return !pairingChangeUnderway() && currentPairing() === owner.pairing;
}

/**
 * Opens the native window for one pairing.
 *
 * A binary built before the pairing-aware receiver takes one argument and
 * would pass messages on with no owner, which no send may use, so the window
 * stays shut there.
 *
 * @param deadline - When the window closes, in epoch milliseconds.
 * @param connectionId - The pairing a message captured in it belongs to.
 */
function openAutoReadWindow(deadline: number, connectionId: string): void {
  try {
    OtpSmsConsentModule?.openAutoReadWindow(deadline, connectionId);
  } catch {
    closeAutoReadWindow();
  }
}
