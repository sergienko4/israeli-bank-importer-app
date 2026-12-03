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
import { loadConnection } from '../auth/connectionStore';
import { loadBackgroundCaptureHoldAllowed } from './otpBackgroundGate';
import { MAX_EXPECTATION_MS } from './otpExpectedWindow';

/**
 * Counts calls so a slow one can tell it has been overtaken.
 *
 * Module state on purpose: the window is a single piece of device state, and
 * every caller is writing that same one.
 */
let generation = 0;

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
  generation += 1;
  OtpSmsConsentModule?.closeAutoReadWindow();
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
 * reopening a window nobody is watching any more.
 *
 * @param pending - Requests the importer reports as awaiting a code.
 * @param now - Current time in epoch milliseconds.
 * @param connectionId - The pairing the window may answer for. Omitted reads
 *   the stored pairing; an empty one closes the window, because a message it
 *   captured could not be attributed.
 */
export async function syncAutoReadWindow(
  pending: readonly PendingOtpRequest[],
  now: number = Date.now(),
  connectionId?: string,
): Promise<void> {
  generation += 1;
  const mine = generation;
  const deadline = autoReadWindowDeadline(pending, now);
  if (deadline === null) {
    closeWindow();
    return;
  }
  const owner = await windowOwner(connectionId);
  // A close that waited for storage must not override a newer open.
  if (mine !== generation) return;
  if (owner === '') {
    closeWindow();
    return;
  }
  const allowed = await loadBackgroundCaptureHoldAllowed();
  if (mine !== generation) return;
  if (!allowed) {
    closeWindow();
    return;
  }
  try {
    OtpSmsConsentModule?.openAutoReadWindow(deadline, owner);
  } catch {
    // A binary built before the pairing-aware receiver takes one argument.
    OtpSmsConsentModule?.openAutoReadWindow(deadline);
  }
}

/**
 * The pairing the window may answer for.
 *
 * @param connectionId - A pairing supplied by the caller, when it has one.
 * @returns The supplied pairing, the stored one, or empty when there is none.
 */
async function windowOwner(connectionId?: string): Promise<string> {
  if (connectionId !== undefined) return connectionId;
  try {
    return (await loadConnection())?.connectionId ?? '';
  } catch {
    return '';
  }
}

/** Closes the native window, on a build that has one. */
function closeWindow(): void {
  OtpSmsConsentModule?.closeAutoReadWindow();
}
