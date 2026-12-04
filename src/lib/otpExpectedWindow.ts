import type { PendingOtpRequest } from '../api/otp';

/**
 * The window during which an arriving message may answer a request right away.
 *
 * This is the containment rule for SMS auto-read. Holding `RECEIVE_SMS` means
 * Android hands the app every message — other banks, other services' codes,
 * private conversations. What keeps that from mattering is that a message is
 * only ever handed to JavaScript, and so only ever submitted, while a request
 * the user's own bank login triggered is still outstanding.
 *
 * Outside the window the receiver does not go silent entirely: with capture
 * switched on it may put a message carrying a code into the bounded native
 * stash, so a code that arrives before the importer asks for one is not lost.
 * Nothing is submitted from there until a request appears and this window
 * decides which one it answers.
 */

/**
 * The longest a request may stay answerable from a message, counted from when
 * the importer raised it.
 *
 * A misconfigured or hostile deadline should not be able to leave the app
 * reading messages for hours, and the cap must not slide with the clock: a
 * request that stays pending keeps the same opening time, so ten minutes after
 * it was raised the app stops choosing it for an automatic answer and the user
 * types the code instead. That is also what lets the automatic-send claim be
 * bounded by the same window without reopening after the claim expires. An
 * opening time in the future is rejected rather than trusted, so the importer's
 * clock cannot stretch the window past the device's own ten-minute bound.
 *
 * The cap bounds which request a code is matched to, not when a request already
 * matched is sent.
 */
export const MAX_EXPECTATION_MS = 10 * 60 * 1000;

/** A pending request the app is currently willing to answer from a message. */
export interface OtpExpectation {
  /** The request a captured code would be submitted against. */
  readonly requestId: string;
  /** Epoch milliseconds after which messages are ignored again. */
  readonly expiresAt: number;
}

/**
 * Opens a window for one pending request.
 *
 * The window closes ten minutes after the request was raised, or at the
 * importer's deadline when that is sooner. It deliberately does not start again
 * on a later poll: the same pending request must not be answerable twice just
 * because ten minutes passed. A request whose opening time is in the future, or
 * whose times are not finite, yields a dead window rather than a sliding one.
 *
 * @param pending - The request awaiting a code.
 * @param now - Current time in epoch milliseconds.
 * @returns The window, expiring at the request's deadline or the cap, or a
 *   `NaN` expiry when the request has no usable opening time.
 */
export function openExpectation(pending: PendingOtpRequest, now: number): OtpExpectation {
  const usable =
    Number.isFinite(pending.createdAt) &&
    Number.isFinite(pending.deadline) &&
    pending.createdAt <= now;
  return {
    requestId: pending.id,
    expiresAt: usable
      ? Math.min(pending.deadline, pending.createdAt + MAX_EXPECTATION_MS)
      : Number.NaN,
  };
}
/**
 * Whether messages may be examined right now.
 *
 * @param expectation - The current window, or `null` when none is open.
 * @param now - Current time in epoch milliseconds.
 * @returns `true` only while the window is strictly unexpired.
 */
export function isExpectationLive(expectation: OtpExpectation | null, now: number): boolean {
  return expectation !== null && now < expectation.expiresAt;
}

/**
 * Chooses which pending request to expect a code for.
 *
 * Picks the soonest deadline rather than the newest request: that is the one
 * about to be lost, and a code arriving now is most likely answering it. A
 * request whose ten-minute window has already closed is not a candidate, even
 * if the importer still lists it: the window may already have answered it, and
 * answering it again could be a second automatic send.
 *
 * A request whose opening time is in the future is ignored rather than
 * clamped: the importer's clock is not this device's, and trusting a future
 * opening would let the window outlive the device's own ten-minute bound.
 * The same clock skew fails closed, costing a code the user can type.
 *
 * @param pending - Requests the importer reports as awaiting a code.
 * @param now - Current time in epoch milliseconds.
 * @returns A window for the most urgent live request, or `null` if none is.
 */
export function pickExpectation(
  pending: readonly PendingOtpRequest[],
  now: number,
): OtpExpectation | null {
  const live = pending.filter(
    (request) =>
      Number.isFinite(request.deadline) &&
      Number.isFinite(request.createdAt) &&
      request.createdAt <= now &&
      request.deadline > now &&
      request.createdAt + MAX_EXPECTATION_MS > now,
  );
  const soonest = live.reduce<PendingOtpRequest | null>(
    (best, request) => (best === null || request.deadline < best.deadline ? request : best),
    null,
  );
  return soonest === null ? null : openExpectation(soonest, now);
}
