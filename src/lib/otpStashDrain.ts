/**
 * Answers a request from a message that was already waiting.
 *
 * The auto-read window only opens once the importer raises a request, so a
 * bank text that arrives first has nowhere to go. The native side holds those
 * messages; this is the decision loop that spends one of them, and it runs with
 * no UI attached and possibly with the app killed.
 *
 * That makes the acknowledgement the security control rather than bookkeeping.
 * A submitted code is consumed from every message carrying it, so it cannot be
 * sent again — banks resend, and a leftover copy is a spent answer still on
 * offer. A code whose fate is unknown is treated the same way, because the
 * importer may have taken it. Every HTTP answer — accepted, rejected, or a
 * transient failure — marks the code spent for the whole connection: the
 * request reached the importer and may already have been judged, so a later
 * request must not spend the same code. Only a refusal that proves the request
 * never started leaves it unspent. The user can still type the code again. An
 * answer the importer gave without judging the code is treated like no answer:
 * its copies leave circulation and the drain reports `unknown`, because another
 * look could only find the code refused.
 *
 * Because it is the security control, one acknowledgement that fails may not
 * abandon the copies behind it, and each has a fallback. A copy of an accepted
 * code, or of one with no verdict, is dropped, or marked spent when the drop
 * fails. A copy of a rejected code is recorded against the request that
 * rejected it, or dropped when the record fails; the ledger already rules the
 * code out for every request.
 *
 * Message bodies are read here and never persisted or logged by this module.
 */
import type { SaveResult } from '../api/manifest';
import { currentPairing } from '../auth/pairingGeneration';
import {
  type BackgroundSubmitPorts,
  ledgerClaim,
  neverJudged,
  type PairedSession,
  recordSpent,
  SendClaimedError,
} from './otpBackgroundSubmit';
import { SendRefusedError } from './otpCaptureSwitch';
import { ACK_MARGIN_MS, MIN_SEND_MS, settleWithin, SUBMIT_DEADLINE_MS } from './otpDeadline';
import { pickExpectation } from './otpExpectedWindow';
import { extractOtpCode } from './otpMessage';
import {
  isHeldFor,
  liveStashEntries,
  selectStashedCode,
  STASH_SPENT,
  stashedCopiesOf,
  type StashedMessage,
} from './otpStash';

/**
 * Everything the drain needs from the outside world.
 *
 * Extends the background submit ports with the three stash operations, so both
 * paths agree on how a session is loaded and a code is sent.
 */
export interface StashDrainPorts extends Omit<BackgroundSubmitPorts, 'capturedConnectionId'> {
  /** Every message currently held, expired ones included. */
  readonly list: () => Promise<StashedMessage[]>;
  /** Drops a message for good, once its code has been accepted. */
  readonly consume: (id: string) => Promise<void>;
  /** Records that a message was already sent against one request. */
  readonly markAttempt: (id: string, requestId: string) => Promise<void>;
  /**
   * Whether this run is still the one the caller is waiting on.
   *
   * A run whose own step outlasted the lock that serialises drains has been
   * superseded, and is working from a list of held messages read before the run
   * that replaced it existed. Sending from that list would offer a code the
   * newer run may already have sent.
   */
  readonly stillOwned: () => boolean;
  /** How long is left before the lock behind this run is released. */
  readonly remainingMs: () => number;
  /**
   * Reads which held codes are already spent, or reserved by a send that is no
   * longer running, once for the whole batch; null when a record cannot be read.
   * A code a running send still holds stays a candidate, as it may be given back.
   */
  readonly spentAmong: (batch: SpentBatch) => Promise<ReadonlySet<string> | null>;
}

/** Held codes to check against the spent record, for one pairing. */
export interface SpentBatch {
  /** The pairing the codes belong to. */
  readonly connectionId: string;
  /** The distinct codes read from the held messages. */
  readonly codes: readonly string[];
}

/**
 * Why the drain stopped.
 *
 * `empty` means nothing is being held. `ambiguous` covers every other reason a
 * held message was not chosen or sent: none carries a code, one was already
 * sent against this request, every copy is already spent, several carry
 * different codes, the spent record could not be read, or the send ledger
 * refused the claim because the request or the code is already held or the
 * ledger could not be used. They are all the same answer to the user — type it
 * yourself — and none of them is worth retrying. `unknown` means a code went out
 * and no verdict came back — no answer at all, or one the importer gave without
 * judging the code — which is also not worth retrying, for the opposite reason.
 * `failed` means reading the stash, the session or the pending request failed
 * before any send, so the code never left the device and another look may
 * still send it. `superseded` means the run ran out of its claim on
 * the drain before its send started — either a newer run has already taken
 * over, too little is left to record what a send did, or the send was still
 * waiting its turn when the run stopped waiting for it — so the code never left
 * the device, and whatever is worth doing is the next run's to do.
 * `not-allowed` means the send was refused as it would have started — the
 * switches had been turned off, the user had signed in elsewhere or
 * disconnected since the session was loaded, or the request window had closed
 * — so the code never left the device and nothing is recorded against it.
 */
export type StashDrainOutcome =
  | 'empty'
  | 'ambiguous'
  | 'no-session'
  | 'no-pending'
  | 'submitted'
  | 'rejected'
  | 'failed'
  | 'unknown'
  | 'superseded'
  | 'not-allowed';

/**
 * Spends at most one held message against the importer's pending request.
 *
 * @param ports - The injected outside world.
 * @returns The reason it stopped, or `submitted` when a code was accepted.
 */
export async function drainStash(ports: StashDrainPorts): Promise<StashDrainOutcome> {
  try {
    if (liveStashEntries(await ports.list(), ports.now()).length === 0) return 'empty';

    const session = await ports.loadSession();
    if (session === null) return 'no-session';

    // Read again, because loading the session can wait behind a sign-in that
    // forgot every code held for the pairing it replaced. A code from the first
    // read would go to the new pairing's importer.
    const live = liveStashEntries(await ports.list(), ports.now());
    const connectionId = session.connectionId ?? '';
    const owned = live.filter((entry) => isHeldFor(entry, connectionId));
    if (owned.length === 0) return 'empty';

    const expectation = pickExpectation(await ports.getPending(session), ports.now());
    if (expectation === null) return 'no-pending';

    // A spent copy that survived in the stash must not make a fresh code look
    // ambiguous: it cannot be sent again, so it is not a competing answer.
    const selectable = await withoutSpent(ports, connectionId, owned);
    const choice = eligibleChoice({ ports, live: selectable, expectation, session });
    return choice === null ? 'ambiguous' : await spendChoice(ports, choice);
  } catch {
    return 'failed';
  }
}

/**
 * Drops held messages whose code already may have reached the importer.
 *
 * The selection rule refuses more than one distinct code because an unrelated
 * service's code parses exactly as cleanly as the bank's. A code the ledger
 * already records as spent, or that a send which is no longer running left
 * reserved, is not a candidate, so counting it would block the one code that
 * may still answer the request.
 *
 * A record that cannot be read offers nothing: ruling out a code it knows
 * nothing about could leave a different code looking like the only answer.
 *
 * @param ports - The injected outside world.
 * @param connectionId - The pairing the codes belong to.
 * @param live - The live held messages.
 * @returns The messages whose codes are not spent, or none when it cannot tell.
 */
async function withoutSpent(
  ports: StashDrainPorts,
  connectionId: string,
  live: readonly StashedMessage[],
): Promise<StashedMessage[]> {
  const codes = [
    ...new Set(
      live
        .map((entry) => extractOtpCode(entry.body))
        .filter((code): code is string => code !== null),
    ),
  ];
  let spent: ReadonlySet<string> | null;
  try {
    spent = await ports.spentAmong({ connectionId, codes });
  } catch {
    spent = null;
  }
  if (spent === null) return [];
  return live.filter((entry) => {
    const code = extractOtpCode(entry.body);
    return code !== null && !spent.has(code);
  });
}

/** What choosing a held code needs. */
interface EligibleChoiceInput {
  readonly ports: StashDrainPorts;
  readonly live: readonly StashedMessage[];
  readonly expectation: { readonly requestId: string; readonly expiresAt: number };
  readonly session: PairedSession;
}

/**
 * Chooses a held code that may answer the request.
 *
 * The code is only chosen here; its spent record and the request's automatic
 * claim are checked inside the send's lane, because by the time the lane is
 * reached a second background send may already have judged the same code. The
 * foreground consent path is not covered by the persisted ledger and is a
 * documented residual.
 *
 * @param input - The ports, live messages, request and session.
 * @returns The choice, or null when no code qualifies.
 */
function eligibleChoice({ ports, live, expectation, session }: EligibleChoiceInput): Choice | null {
  const connectionId = session.connectionId ?? '';
  const found = selectStashedCode(live, {
    requestId: expectation.requestId,
    now: ports.now(),
    connectionId,
  });
  if (found === null) return null;
  return {
    session,
    connectionId,
    requestId: expectation.requestId,
    expiresAt: expectation.expiresAt,
    code: found.code,
    copies: stashedCopiesOf(live, { code: found.code, now: ports.now(), connectionId }),
  };
}

/** A held code chosen to answer a request, with every live copy of it. */
interface Choice {
  /** The session the code will be sent over. */
  readonly session: PairedSession;
  /** The persisted pairing id the code belongs to. */
  readonly connectionId: string;
  /** The importer's id for the request the code answers. */
  readonly requestId: string;
  /** When the importer stops waiting for the code. */
  readonly expiresAt: number;
  /** The code to send. */
  readonly code: string;
  /** Every live held message carrying that code, settled together. */
  readonly copies: readonly StashedMessage[];
}

/**
 * Sends the chosen code and records what became of every copy of it.
 *
 * @param ports - The injected outside world.
 * @param choice - The code, the request it answers, and its copies.
 * @returns What became of the code.
 */
async function spendChoice(ports: StashDrainPorts, choice: Choice): Promise<StashDrainOutcome> {
  const { session, connectionId, requestId, code } = choice;
  const allowance = sendWindow(ports);
  if (allowance === null) return 'superseded';
  const { reserve, releaseClaim } = ledgerClaim(ports, {
    connectionId,
    requestId,
    code,
    expiresAt: choice.expiresAt,
  });
  const result = await sent(
    (claim) =>
      ports.submit({
        session,
        requestId,
        code,
        claim,
        stillOpen: () => ports.now() < choice.expiresAt,
        reserve,
        releaseClaim,
      }),
    ports,
    allowance,
  );
  if (result === 'claimed') return 'ambiguous';
  if (result === 'abandoned') return 'superseded';
  if (result === 'not-allowed') return 'not-allowed';
  // Recorded before the copies are read again, so a later drain rules the code
  // out even if that read never returns and this run is cut off. Both waits are
  // bounded, so neither can hold the copies unacknowledged past the lease.
  await recordSpent({ ports, connectionId, code });
  const copiesNow = await freshCopies(ports, choice);
  return settle(ports, choice, { result, copies: copiesNow });
}

/**
 * How long this run may spend on the send, or null when it must not make one.
 *
 * A send is only safe while there is room left to record what it did. The reads
 * before it have no deadline of their own, so how much of the run they consumed
 * is unknowable in advance and a fixed constant would compose with them into
 * something longer than the run's claim on the lock — leaving the lock to
 * release with the message still on offer and the next drain sending the same
 * code. Taking the deadline from what is left instead makes that bound hold
 * whatever the reads cost, and refuses the send outright once too little is
 * left to be worth starting one.
 *
 * @param ports - The injected outside world, carrying this run's lease.
 * @returns Milliseconds the send may take, or null when there is no room.
 */
function sendWindow(ports: StashDrainPorts): number | null {
  if (!ports.stillOwned()) return null;
  const room = ports.remainingMs() - ACK_MARGIN_MS;
  return room >= MIN_SEND_MS ? Math.min(SUBMIT_DEADLINE_MS, room) : null;
}

/**
 * Gives the code to the importer, keeping a lost answer apart from a failure.
 *
 * The send is wrapped on its own because it is the only step that can leave
 * something behind. Everything before it is a read, so a failure there means the
 * importer was never given the code and the message is still worth trying; a
 * failure here means the request was already on its way when the connection
 * went, which is the ordinary case for a capture made in someone's pocket. The
 * importer may well have taken the code and forwarded it to the bank with only
 * the answer lost, so the caller must treat it as spent rather than send again.
 *
 * Silence is treated the same as a failure, and on a deadline, because nothing
 * underneath enforces one: an importer that accepts the connection and then says
 * nothing would otherwise leave the caller with no answer to act on at the
 * moment it most needs one.
 *
 * A send refused as it would have started is kept apart as well: it is the one
 * failure that proves the code never left the device, and the gate releases the
 * claim it took before throwing. A claim the send ledger refused outright —
 * the request or the code is already held, or the ledger could not be used —
 * leaves nothing of this run's recorded either.
 *
 * So is a send that had not started when the wait ran out. A send waits its turn
 * behind any change to the switches before it starts, and that wait counts
 * against the same deadline. Reporting a send that never started as `unknown`
 * would spend a code the importer never saw, and the send would then go out
 * late, after this run could record anything. So the send claims its start from
 * here, and once the wait is over the claim is refused, along with the send.
 *
 * @param submit - The send, already bound to its session, request and code,
 *   given the claim it must make as it starts.
 * @param ports - The injected outside world, carrying this run's lease.
 * @param ms - How long to wait, already trimmed to what the run has left.
 * @returns What the importer said, `unknown` when it never said anything,
 *   `not-allowed` when the send was refused before it started, `claimed` when
 *   the send ledger refused the claim, or `abandoned` when it was still waiting
 *   to start, or had too little time left to start.
 */
async function sent(
  submit: (claim: () => boolean) => Promise<SaveResult>,
  ports: StashDrainPorts,
  ms: number,
): Promise<SaveResult | 'unknown' | 'not-allowed' | 'claimed' | 'abandoned'> {
  const start = startClaim(ports, ms);
  let answer: SaveResult | 'unknown' | 'not-allowed' | 'claimed' | undefined;
  const asking = (async () => {
    try {
      answer = await submit(start.claim);
    } catch (error) {
      if (error instanceof SendClaimedError) answer = 'claimed';
      else if (error instanceof SendRefusedError) answer = 'not-allowed';
      else answer = 'unknown';
    }
  })();
  await settleWithin(asking, ms);
  return start.stop(answer !== undefined) ? 'abandoned' : (answer ?? 'unknown');
}

/** The drain's half of a send's claim on its own start. */
interface StartClaim {
  /** Asked once by the send as it would start. True means it has started. */
  readonly claim: () => boolean;
  /**
   * Stops waiting for the send. A send that neither settled nor started by now
   * is abandoned, and a claim it makes later is refused.
   *
   * @param settled - Whether the send had settled by the time the wait ended.
   * @returns True when the send was abandoned, or was refused its start.
   */
  readonly stop: (settled: boolean) => boolean;
}

/**
 * Lets a send start only while this run is still waiting for it.
 *
 * Whichever comes first — the send claiming its start, or the run stopping its
 * wait — settles the matter, because both happen on the one JavaScript thread.
 * A claim also needs this run to still hold its lease, with at least the
 * minimum send time left of its allowance, for the reason {@link sendWindow}
 * refuses a send with less: one squeezed into a sliver is near-certain to be
 * cut off unanswered, spending the code for nothing.
 *
 * @param ports - The injected outside world, carrying this run's lease.
 * @param ms - How long the run waits for the send.
 * @returns The claim to give the send, and the way to stop waiting.
 */
function startClaim(ports: StashDrainPorts, ms: number): StartClaim {
  const endsWithRemaining = ports.remainingMs() - ms;
  let state: 'waiting' | 'started' | 'abandoned' = 'waiting';
  return {
    claim: () => {
      if (state !== 'waiting') return false;
      const room = ports.remainingMs() - endsWithRemaining;
      state = ports.stillOwned() && room >= MIN_SEND_MS ? 'started' : 'abandoned';
      return state === 'started';
    },
    stop: (settled) => {
      if (!settled && state === 'waiting') state = 'abandoned';
      return state === 'abandoned';
    },
  };
}

/** A completed send and the copies that must be acknowledged. */
interface Settlement {
  readonly result: SaveResult | 'unknown';
  readonly copies: readonly StashedMessage[];
}

/**
 * Records a completed send against every live copy of the submitted code.
 *
 * The code is already marked spent for the whole connection, not just this
 * request: every HTTP answer means the request reached the importer, so the
 * code may already have been judged. An accepted code, and one with no verdict,
 * also leave circulation on every copy: a later drain must not offer them
 * again, and leaving the bodies in place would block the live codes behind
 * them. A rejected code is recorded against the request that rejected it.
 *
 * @param ports - The injected outside world.
 * @param choice - The code and request that were sent.
 * @param settlement - The importer's answer and every live copy of the code.
 * @returns What became of the code.
 */
async function settle(
  ports: StashDrainPorts,
  choice: Choice,
  { result, copies: acknowledged }: Settlement,
): Promise<StashDrainOutcome> {
  const outcome = verdict(result);
  const consume = (id: string): Promise<void> => ports.consume(id);
  const acknowledge =
    outcome === 'rejected'
      ? orElse((id) => ports.markAttempt(id, choice.requestId), consume)
      : orElse(consume, (id) => ports.markAttempt(id, STASH_SPENT));
  await acknowledgeEach(acknowledged, acknowledge);
  return outcome;
}

/**
 * Reads the importer's answer as what became of the code.
 *
 * An answer given without judging the code (a 5xx, 408 or 429) is a lost
 * verdict, not a failure: the request reached the importer, which may have
 * forwarded the code before failing, so it is reported as `unknown` like a
 * send that never answered.
 *
 * @param result - The importer's answer, or `unknown` when none came.
 * @returns What became of the code.
 */
function verdict(result: SaveResult | 'unknown'): 'submitted' | 'rejected' | 'unknown' {
  if (result === 'unknown') return 'unknown';
  if (result.ok) return 'submitted';
  return neverJudged(result.status) ? 'unknown' : 'rejected';
}

/**
 * Re-reads the held messages after the send, so a copy that arrived while the
 * request was in flight is acknowledged too.
 *
 * The re-list must belong to the pairing that sent. A sign-in that lands while
 * the request is in flight replaces the stash, and the replacement's messages
 * are captured for another importer; acknowledging one of them because it
 * happens to carry the same code would consume a message this send never
 * answered. The pairing is checked on both sides of the await, because the
 * change can land while the list is being read.
 *
 * The read gets only what the run has left beyond the room kept for the
 * acknowledgements. A store that never answers would otherwise hold the copies
 * unacknowledged until the lease ran out, and the next run would find them
 * still on offer. When the read fails or runs out of time, the copies known
 * before the send are acknowledged instead; a copy that arrived meanwhile stays
 * held, but the code is already recorded as spent, so no drain offers it.
 *
 * @param ports - The injected outside world.
 * @param choice - The code, the copies it had before the send, and the pairing
 *   that sent it.
 * @returns Every live copy of the code known now, from the sending pairing.
 */
async function freshCopies(
  ports: StashDrainPorts,
  choice: Choice,
): Promise<readonly StashedMessage[]> {
  const { code, copies, session, connectionId } = choice;
  const room = ports.remainingMs() - ACK_MARGIN_MS;
  if (room <= 0 || currentPairing() !== session.pairing) return copies;
  let listed: StashedMessage[] | undefined;
  const reading = (async () => {
    try {
      listed = await ports.list();
    } catch {
      // The copies known before the send are acknowledged instead.
    }
  })();
  await settleWithin(reading, room);
  if (listed === undefined || currentPairing() !== session.pairing) return copies;
  return stashedCopiesOf(liveStashEntries(listed, ports.now()), {
    code,
    now: ports.now(),
    connectionId,
  });
}

/**
 * Pairs an acknowledgement with the one to fall back on when it fails.
 *
 * The two are interchangeable for this purpose: dropping a message and marking
 * it both stop a later drain choosing it, and after the importer has judged the
 * code, keeping the message has no value left to protect.
 *
 * @param primary - What this acknowledgement is meant to do.
 * @param fallback - What to do instead when that fails.
 * @returns An acknowledgement for one held message.
 */
function orElse(
  primary: (id: string) => Promise<void>,
  fallback: (id: string) => Promise<void>,
): (id: string) => Promise<void> {
  return async (id) => {
    try {
      await primary(id);
    } catch {
      await fallback(id);
    }
  };
}

/**
 * Acknowledges held messages one after another.
 *
 * Sequential on purpose: every native acknowledgement rewrites the whole stored
 * list, so two of them in flight at once can lose one of the two edits — which
 * is the entry left behind that this exists to remove.
 *
 * @param copies - The messages to acknowledge.
 * @param acknowledge - What to do with each one's id.
 */
async function acknowledgeEach(
  copies: readonly StashedMessage[],
  acknowledge: (id: string) => Promise<void>,
): Promise<void> {
  await copies.reduce(
    (previous, copy) => previous.then(() => attempted(acknowledge(copy.id))),
    Promise.resolve(),
  );
}

/**
 * Waits for one acknowledgement, treating a failure as done with.
 *
 * A copy that cannot be acknowledged even by the fallback must not strand the
 * copies behind it, and must not turn an accepted code into a reported failure:
 * the importer has that code either way, and saying otherwise is how it comes
 * to be sent twice. What is left behind expires with the rest of the stash.
 *
 * @param promise - The acknowledgement in flight.
 */
async function attempted(promise: Promise<void>): Promise<void> {
  try {
    await promise;
  } catch {
    // Deliberately nothing: both ways of taking the message out of circulation
    // have already been tried.
  }
}
