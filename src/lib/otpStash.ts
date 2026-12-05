/**
 * Messages held because they arrived before anyone asked for a code.
 *
 * A bank frequently sends the one-time code *before* the importer raises its
 * request. `SMS_RECEIVED` is a one-shot broadcast and the app holds
 * `RECEIVE_SMS` rather than `READ_SMS`, so a message dropped at that moment is
 * gone for good — there is no inbox to look back at. Holding it briefly is what
 * makes that ordering survivable.
 *
 * The stash keeps raw bodies rather than extracted digits on purpose.
 * {@link extractOtpCode}'s rule — exactly one distinct standalone run of 4-8
 * digits *in the whole message* — cannot be re-checked from digits alone, so
 * storing only a code would mean reimplementing that rule natively and keeping
 * two copies of a security-critical decision in step. The body therefore
 * survives until TypeScript can read it, and no longer: see {@link STASH_TTL_MS}.
 */
import { extractOtpCode } from './otpMessage';

/**
 * How long a held message stays eligible.
 *
 * Matches the auto-read window cap, so a message can never be acted on at a
 * moment when a freshly opened window would already have expired.
 */
export const STASH_TTL_MS = 10 * 60 * 1000;

/**
 * The marker that takes a held message out of circulation for good.
 *
 * `attempted` normally names a request a message was sent to, which stops only
 * that request choosing it again. That is the right scope for a rejection — a
 * later request asks a different question — but the wrong one for a code the
 * importer has accepted: that message is spent for everybody, and the only
 * reason it still exists is that the write meant to delete it failed.
 *
 * Marking it with a value the importer cannot issue says so durably, through
 * the same single native write, and needs nothing new stored anywhere.
 */
export const STASH_SPENT = '*spent*';

/**
 * A message held natively because no code was being waited for when it arrived.
 *
 * The native side caps how many of these exist at once and evicts the oldest,
 * because anyone who knows the phone number can send one. That bound lives
 * where the eviction happens rather than being mirrored here.
 */
export interface StashedMessage {
  /** Content-derived identity, stable across a redelivered broadcast. */
  readonly id: string;
  /** The raw text. Parsed here, never sent anywhere. */
  readonly body: string;
  /** Originating address, kept to tell messages apart. */
  readonly sender: string;
  /** When the network handed it over, epoch milliseconds. */
  readonly receivedAt: number;
  /** Requests this message has already been submitted against. */
  readonly attempted: readonly string[];
  /** The pairing the message was captured under. Legacy entries have none. */
  readonly connectionId?: string;
}

/** A held message and the code it turned out to contain. */
export interface StashedCode {
  /** The message the code came from, so the caller can acknowledge it. */
  readonly entry: StashedMessage;
  /** The code to submit. */
  readonly code: string;
}

/**
 * How far past now a held message may be dated and still be read. The native
 * stash dates nothing in the future, so this only absorbs the wall clock
 * stepping back after a message was held. Matches the native allowance.
 */
export const STASH_CLOCK_SKEW_MS = 60 * 1000;

/**
 * Discards held messages that have aged out or are dated in the future.
 *
 * The timestamp comes from the network, so a future value would otherwise stay
 * live until the device clock caught up. The native stash drops the same
 * entries; this check keeps the JS-only release from selecting one first.
 *
 * @param entries - Everything currently held.
 * @param now - Current time in epoch milliseconds.
 * @returns Only those dated no more than {@link STASH_CLOCK_SKEW_MS} after now
 *   and inside {@link STASH_TTL_MS}.
 */
export function liveStashEntries(
  entries: readonly StashedMessage[],
  now: number,
): StashedMessage[] {
  return entries.filter(
    (entry) =>
      entry.receivedAt <= now + STASH_CLOCK_SKEW_MS && now - entry.receivedAt < STASH_TTL_MS,
  );
}

/**
 * Whether a held message was captured under the given pairing.
 *
 * A pairing with no id owns nothing, so a message that names no pairing either
 * cannot match it on that absence alone.
 *
 * @param entry - A held message.
 * @param connectionId - The pairing asking, empty when it has no id.
 * @returns True only for a message captured under that same, non-empty pairing.
 */
export function isHeldFor(entry: StashedMessage, connectionId: string): boolean {
  return connectionId !== '' && entry.connectionId === connectionId;
}

/**
 * Finds every held message carrying one code.
 *
 * Banks resend, so one code can sit in two messages. Acknowledging only the
 * copy that happened to be chosen leaves its twin live: after an accepted code
 * that is a message whose answer is already spent, and after a rejected one it
 * is the entry the next drain picks up to send the same wrong code again.
 *
 * Unlike {@link selectStashedCode} this deliberately still returns a copy
 * marked {@link STASH_SPENT}. That marker only exists because the delete that
 * should have removed the message failed, so a later drain accepting the same
 * code is the one remaining chance to retry it and get the raw message body off
 * the device. Filtering here would strand that body for the rest of the hold.
 *
 * @param entries - Everything currently held.
 * @param query - The submitted code, the clock and the pairing it belongs to.
 * @returns Every live message whose body carries that code.
 */
export function stashedCopiesOf(
  entries: readonly StashedMessage[],
  query: CopyQuery,
): StashedMessage[] {
  return liveStashEntries(entries, query.now).filter(
    (entry) => isHeldFor(entry, query.connectionId) && extractOtpCode(entry.body) === query.code,
  );
}

/** What {@link stashedCopiesOf} needs to identify every live copy. */
export interface CopyQuery {
  /** The code that was submitted. */
  readonly code: string;
  /** Current time in epoch milliseconds. */
  readonly now: number;
  /** The pairing every acknowledged copy must belong to. */
  readonly connectionId: string;
}

/** What {@link selectStashedCode} needs to answer one request. */
export interface SelectionQuery {
  /** The request a code would be submitted against. */
  readonly requestId: string;
  /** Current time in epoch milliseconds. */
  readonly now: number;
  /** The pairing the code must have been captured under. */
  readonly connectionId: string;
}

function spent(entry: StashedMessage): boolean {
  return entry.attempted.includes(STASH_SPENT);
}

/**
 * Chooses the code that may answer one request, if it is unambiguous.
 *
 * Two rules make this safe to run without anyone watching. A message already
 * submitted against this request is skipped, so a code the importer rejected is
 * never sent twice and cannot spend the bank's few attempts in a loop. And when
 * the live messages carry more than one distinct code — an unrelated service's
 * one-time code parses exactly as cleanly as a bank's — nothing is chosen at
 * all, which costs the user a few seconds of typing and never an attempt.
 *
 * A message marked {@link STASH_SPENT} is skipped whoever is asking.
 *
 * @param entries - Everything currently held.
 * @param query - The request, the clock and the pairing it may answer for.
 * @returns The code and the message it came from, or null when none qualifies.
 */
export function selectStashedCode(
  entries: readonly StashedMessage[],
  query: SelectionQuery,
): StashedCode | null {
  const candidates = liveStashEntries(entries, query.now)
    .filter(
      (entry) =>
        isHeldFor(entry, query.connectionId) &&
        !spent(entry) &&
        !entry.attempted.includes(query.requestId),
    )
    .map((entry) => ({ entry, code: extractOtpCode(entry.body) }))
    .filter((candidate): candidate is StashedCode => candidate.code !== null);
  if (new Set(candidates.map((candidate) => candidate.code)).size !== 1) {
    return null;
  }
  // Seeded with null rather than relying on the check above guaranteeing a
  // first element: the guarantee holds, but it is one indirection away from
  // the call and an empty reduce throws rather than returning nothing.
  return candidates.reduce<StashedCode | null>(
    (newest, candidate) =>
      newest === null || candidate.entry.receivedAt >= newest.entry.receivedAt ? candidate : newest,
    null,
  );
}
