/**
 * Submits a bank one-time code found in an SMS without any UI attached.
 *
 * This is the zero-touch path: it may run while the app is backgrounded or
 * killed, so it has no screen to report to and no user to correct it. That
 * makes every stopping condition a security control rather than an
 * optimisation, and each one is pinned by a test beside this file.
 *
 * Two properties are deliberate:
 *
 * - Extraction happens before any I/O. A message that carries no unambiguous
 *   code is dropped locally, so an ordinary text never reaches the network and
 *   never leaves the device.
 * - The importer's own pending list is the authority on whether a code is
 *   wanted. A message arriving when nothing is pending is discarded, which is
 *   what stops a spoofed or replayed text from being acted on.
 *
 * The message body is never persisted or logged: it exists as an argument and
 * is discarded when this returns.
 */
import type { Session } from '../api/importerClient';
import type { SaveResult } from '../api/manifest';
import type { PendingOtpRequest } from '../api/otp';
import { SendRefusedError } from './otpCaptureSwitch';
import { ACK_MARGIN_MS, MIN_SEND_MS, settleWithin } from './otpDeadline';
import { pickExpectation } from './otpExpectedWindow';
import { extractOtpCode } from './otpMessage';

/**
 * A session, labelled with the pairing it was loaded for.
 *
 * The user can sign in to another importer or disconnect while background work
 * is still reading the request it answers. The label lets the send refuse to go
 * out over a session that pairing no longer stands behind.
 */
export interface PairedSession extends Session {
  /** The pairing number in force when the stored pair was read. */
  readonly pairing: number;
}

/** Why an automatic send was refused because the request already had its one. */
export class SendClaimedError extends Error {
  /** Names the refusal, so it survives being caught as a plain error. */
  constructor() {
    super('This request already had its automatic send.');
    this.name = 'SendClaimedError';
  }
}

/**
 * One code, ready to be given to the importer.
 *
 * A send can wait its turn behind a change to the switches before it starts, and
 * its caller may stop waiting for it in that time. `claim` is how the two agree
 * on which happened first.
 */
export interface CodeSend {
  /** The session the code goes over, labelled with its pairing. */
  readonly session: PairedSession;
  /** The importer's id for the request the code answers. */
  readonly requestId: string;
  /** The code read from the message. */
  readonly code: string;
  /**
   * Asked once, in the same step that would start the request. False means the
   * caller has stopped waiting, or no longer has room to record what the send
   * did, and the request must not be made. True means it has started, and the
   * caller can no longer take it back.
   */
  readonly claim: () => boolean;
  /**
   * Reports whether the importer is still waiting for this code.
   *
   * Asked in the switch turn before {@link reserve}, so a send queued past the
   * request's deadline or the ten-minute cap takes no claim. Asked again in the
   * same synchronous step as {@link claim}, so a window that closed while the
   * claim was being written refuses the send rather than posting a code the
   * importer has already given up on.
   */
  readonly stillOpen: () => boolean;
  /**
   * Checks the persisted spent-code record and reserves the request's one
   * automatic send and the one use of its code, in a single write.
   *
   * Runs inside the per-request lane and the switch turn, only after the
   * switches, the pairing and {@link stillOpen} have passed, so the read, the
   * check and the write are ordered with every other send for the same request.
   * Reserving the code as well stops a second request from sending it while
   * this POST is in flight, or after a restart before it settled. False means
   * the pairing, request or code is empty, the request or the code is already
   * reserved, the code may already have been judged, the ledger ports are
   * missing, or the records cannot be read; the send must not start and nothing
   * may be released.
   */
  readonly reserve: () => Promise<boolean>;
  /**
   * Releases the reservations {@link reserve} took when the send is refused
   * before the request starts.
   *
   * Runs inside the lane too, so a send still queued when its caller gives up
   * cannot leave the request or the code reserved after it is refused.
   */
  readonly releaseClaim: () => Promise<void>;
}

/**
 * Everything the background path needs from the outside world.
 *
 * These are injected rather than imported so the decision logic can be tested
 * without a device, a network, or a running app.
 */
export interface BackgroundSubmitPorts {
  /** The stored connection, or null when the device is not paired. */
  readonly loadSession: () => Promise<PairedSession | null>;
  /** The importer's current outstanding one-time-code requests. */
  readonly getPending: (session: Session) => Promise<PendingOtpRequest[]>;
  /**
   * Sends a code against one request. It refuses if the pairing has changed,
   * calls `reserve` before the request goes out, and calls `releaseClaim` if it
   * refuses after reserving.
   */
  readonly submit: (send: CodeSend) => Promise<SaveResult>;
  /** The current time, injected so expiry is testable. */
  readonly now: () => number;
  /**
   * The pairing the message was captured under.
   *
   * A body handed over by the native window names its pairing; a body captured
   * without one is refused rather than sent to whoever is paired now. The
   * headless caller therefore always passes a string, using `''` when the wake
   * carried no id.
   */
  readonly capturedConnectionId: string;
  /** Claims the one automatic send for a request and its code; optional for pure tests. */
  readonly claim?: (reservation: LedgerClaimInput) => Promise<boolean>;
  /** Releases both reservations after a send that never started. */
  readonly release?: (reservation: Omit<LedgerClaimInput, 'expiresAt'>) => Promise<void>;
  /** Records a code that may already have reached the importer. */
  readonly markSpent?: (use: LedgerCodeUse) => Promise<void>;
  /**
   * Reports whether a code may already have reached the importer, or is
   * reserved by a send that is no longer running.
   */
  readonly isSpent?: (use: LedgerCodeUse) => Promise<boolean>;
  /**
   * How long the caller will keep waiting. Once it returns, nothing keeps the
   * process running, so a send starts only with at least `MIN_SEND_MS` left.
   */
  readonly remainingMs: () => number;
}

/** The ledger ports a send must have before it may reserve a claim. */
type LedgerPorts = Pick<BackgroundSubmitPorts, 'claim' | 'isSpent' | 'markSpent' | 'release'>;

/** One send's identity in the persisted ledger. */
interface LedgerClaimInput {
  /** The pairing the code and request belong to. */
  readonly connectionId: string;
  /** The importer's id for the request. */
  readonly requestId: string;
  /** The code the send would submit. */
  readonly code: string;
  /** When the importer stops waiting. */
  readonly expiresAt: number;
}

/** One code, as the spent-code record keys it. */
interface LedgerCodeUse {
  /** The pairing the code belongs to. */
  readonly connectionId: string;
  /** The code read from the message. */
  readonly code: string;
}

/**
 * Binds a send to the persisted spent-code record and its one claim.
 *
 * A send with no ledger, or one missing any of the ports that make the record
 * durable, may not start: that is the fail-closed answer to a caller wired
 * without the claim. So may one missing its pairing, request or code, since the
 * record could not tell it apart from another send missing the same. The claim
 * is taken only after the code is known not to be spent, and `releaseClaim`
 * undoes it only for the caller that took it, and only once, so a refusal
 * cannot remove a claim another send owns. A release that fails is left to
 * expire: the refusal it follows still proves the code never left the device.
 *
 * @param ports - The ledger ports, possibly absent on a partly wired caller.
 * @param input - The pairing, request, code and deadline.
 * @returns The reserve and release callbacks the send gate uses.
 */
export function ledgerClaim(
  ports: LedgerPorts,
  input: LedgerClaimInput,
): { reserve: () => Promise<boolean>; releaseClaim: () => Promise<void> } {
  const { claim, isSpent, release } = ports;
  const { connectionId, requestId, code } = input;
  let reserved = false;
  return {
    reserve: async () => {
      if (!fullyWired(ports) || connectionId === '' || requestId === '' || code === '') {
        return false;
      }
      try {
        if (await isSpent?.({ connectionId, code })) return false;
        reserved = (await claim?.(input)) === true;
        return reserved;
      } catch {
        return false;
      }
    },
    releaseClaim: async () => {
      if (!reserved) return;
      reserved = false;
      try {
        await release?.({ connectionId, requestId, code });
      } catch {
        // The claim expires on its own; the send it guarded never started.
      }
    },
  };
}

/**
 * Whether every port that makes the spent-code record durable is wired.
 *
 * @param ports - The ledger ports, possibly absent on a partly wired caller.
 * @returns True only when all four are present.
 */
function fullyWired(ports: LedgerPorts): boolean {
  const { claim, isSpent, markSpent, release } = ports;
  return (
    claim !== undefined && isSpent !== undefined && markSpent !== undefined && release !== undefined
  );
}

/**
 * Why the background path stopped.
 *
 * Every value except `submitted` means nothing was accepted. They are distinct
 * so the caller can tell "we chose not to" from "we tried and could not", and —
 * because this path has no screen and may be retried — "we do not know".
 * `failed` is a read that never reached the importer with the code, so the
 * code is unspent and another look is free. `unknown` is a code that reached
 * the importer with no verdict on it: the connection went mid-send, or the
 * importer answered without judging it. `not-allowed` means the send was
 * refused as it would have started — the switches had been turned off, the
 * user had signed in elsewhere or disconnected since the session was loaded,
 * the request window had closed, too little time was left, or the request was
 * already claimed or the code already spent — so the code never left the
 * device on this call.
 */
export type BackgroundSubmitOutcome =
  | 'no-code'
  | 'no-session'
  | 'no-pending'
  | 'submitted'
  | 'rejected'
  | 'failed'
  | 'unknown'
  | 'not-allowed';

/** The pairing, ports and code a send may have spent. */
export interface SpentContext {
  /** The ports carrying the spent-code record and the time left to write it. */
  readonly ports: Pick<BackgroundSubmitPorts, 'markSpent' | 'remainingMs'>;
  /** The pairing the code belongs to. */
  readonly connectionId: string;
  /** The code that may have reached the importer. */
  readonly code: string;
}

/** The request a code should answer, once one has been found. */
interface Target {
  /** The session the code will be sent over. */
  readonly session: PairedSession;
  /** The importer's id for the request awaiting a code. */
  readonly requestId: string;
  /** When the importer stops waiting for the code. */
  readonly deadline: number;
}

/**
 * Attempts to satisfy an outstanding one-time-code request from a message.
 *
 * @param body - The raw SMS text. Read and turned into digits here, never
 * stored by this path.
 * @param ports - The injected outside world.
 * @returns The reason it stopped, or `submitted` when a code was accepted.
 */
export async function autoSubmitFromMessage(
  body: string,
  ports: BackgroundSubmitPorts,
): Promise<BackgroundSubmitOutcome> {
  const code = extractOtpCode(body);
  if (code === null) return 'no-code';

  const target = await intendedRequest(ports);
  return typeof target === 'string' ? target : send(ports, target, code);
}

/**
 * Finds the request a captured code should answer, if there is one.
 *
 * Kept apart from the send so their failures can be told apart. Everything here
 * is a read: nothing has been given to the importer yet, so a failure leaves the
 * code unspent and asking again is free.
 *
 * @param ports - The injected outside world.
 * @returns The request to answer, or why there is nothing to answer.
 */
async function intendedRequest(
  ports: BackgroundSubmitPorts,
): Promise<Target | 'no-session' | 'no-pending' | 'failed' | 'not-allowed'> {
  // A body captured without a pairing can never be sent, so loading a session
  // for it would only renew a token and risk a retry for nothing.
  if (ports.capturedConnectionId === '') return 'not-allowed';
  try {
    const session = await ports.loadSession();
    if (session === null) return 'no-session';
    if (ports.capturedConnectionId !== session.connectionId) {
      // The body was captured for a pairing this device has left. Sending it
      // over the current session would answer a request it never belonged to.
      return 'not-allowed';
    }

    const expectation = pickExpectation(await ports.getPending(session), ports.now());
    if (expectation === null) return 'no-pending';

    return { session, requestId: expectation.requestId, deadline: expectation.expiresAt };
  } catch {
    return 'failed';
  }
}

/**
 * Reports whether a failing status means the importer never actually judged the
 * code.
 *
 * Those failures are the importer's problem, not the code's, so the request may
 * be retried by hand. The code itself is still recorded as spent: the request
 * reached the importer, and a proxy error says nothing about whether the
 * importer forwarded the code before failing. Only a refusal that proves the
 * request never started leaves the code unspent.
 *
 * Lives here rather than beside either caller because both submission paths
 * have to read a refusal the same way. One treating a 503 as a verdict while
 * the other treats it as a hiccup would make a code's fate depend on which
 * wake-up happened to pick it up.
 *
 * @param status - The HTTP status behind the failure, where there was one.
 * @returns True when the failure is the importer's rather than the code's.
 */
export function neverJudged(status: number | undefined): boolean {
  if (status === undefined) return false;
  return status >= 500 || status === 408 || status === 429;
}

/**
 * Gives the code to the importer, and reports what became of it.
 *
 * A throw here is *not* reported as a failure. The request was already on its
 * way when the connection went — the phone leaving the network mid-send is the
 * ordinary case for a pocket capture — so the importer may well have taken the
 * code and forwarded it to the bank, with only the answer lost. Calling that a
 * failure would invite a caller to send the same code again, and a bank grants
 * only a handful of attempts before it locks the request out.
 *
 * A refusal the importer never made is separated out too, but only in what it
 * tells the caller. A 503 is reported as `unknown` rather than `rejected`: the
 * request reached the importer, and a proxy error says nothing about whether
 * the importer forwarded the code before failing. The code is recorded as
 * spent, so no automatic path offers it again, and the caller stops looking
 * rather than retrying a send that can only be refused.
 *
 * A send refused as it would have started is the one throw that proves nothing
 * went out.
 *
 * The send can wait its turn behind a switch write, or be reached only after a
 * slow load, and the task stops waiting for it once its budget is spent. After
 * the task returns nothing keeps the process running, so a request started then
 * could be cut off or frozen mid-flight. The claim therefore refuses a start
 * with less than {@link MIN_SEND_MS} left. The message was handed over rather
 * than held, so a refused code never leaves the device and is typed by hand.
 *
 * The persisted claim is taken by `submit` inside the same lane, through
 * {@link CodeSend.reserve}, so a restart or a second direct send cannot spend
 * the same request twice. The same gate releases it through
 * {@link CodeSend.releaseClaim} if the request is refused before it starts, so
 * a send still queued when this caller gives up cannot strand the claim either.
 *
 * @param ports - The injected outside world.
 * @param target - The session and request the code answers.
 * @param code - The digits taken from the message.
 * @returns Whether the code was accepted, refused, left in doubt, or never
 *   sent.
 */
async function send(
  ports: BackgroundSubmitPorts,
  target: Target,
  code: string,
): Promise<BackgroundSubmitOutcome> {
  const connectionId = target.session.connectionId ?? '';
  const context = { ports, connectionId, code };
  const { reserve, releaseClaim } = ledgerClaim(ports, {
    connectionId,
    requestId: target.requestId,
    code,
    expiresAt: target.deadline,
  });
  let result: SaveResult;
  try {
    result = await ports.submit({
      ...target,
      code,
      claim: () => ports.remainingMs() >= MIN_SEND_MS,
      stillOpen: () => ports.now() < target.deadline,
      reserve,
      releaseClaim,
    });
  } catch (error) {
    return refused(error, context);
  }
  // Outside the try: a record that cannot be written must not turn an answer
  // the importer gave into a send whose fate is unknown.
  return classify(result, context);
}

/**
 * Records what a completed request did to the code.
 *
 * Every answer means the request reached the importer, so the code may already
 * have been judged and is recorded as spent whatever the status. The outcome
 * still tells a refusal apart from an outage: a status the importer never
 * judged is `unknown`, because the code may have reached the bank, and only a
 * judged one is `rejected`.
 *
 * @param result - The importer's answer.
 * @param context - The ports, pairing and code.
 * @returns The outcome.
 */
async function classify(
  result: SaveResult,
  context: SpentContext,
): Promise<BackgroundSubmitOutcome> {
  await recordSpent(context);
  if (result.ok) return 'submitted';
  return neverJudged(result.status) ? 'unknown' : 'rejected';
}

/**
 * Records a send that threw before an answer arrived.
 *
 * A refusal that proves the request never started has already been released by
 * the gate that refused it, so it only reports `not-allowed` here. Anything
 * else may have reached the importer, so the code is spent and the outcome is
 * `unknown`.
 *
 * @param error - The throw.
 * @param context - The ports, pairing and code.
 * @returns The outcome.
 */
async function refused(error: unknown, context: SpentContext): Promise<BackgroundSubmitOutcome> {
  if (error instanceof SendClaimedError || error instanceof SendRefusedError) {
    return 'not-allowed';
  }
  await recordSpent(context);
  return 'unknown';
}

/**
 * Records a code that may have reached the importer as spent, without letting
 * a storage failure, or a store that never answers, change the outcome.
 *
 * A record that cannot be written leaves the request's claim in place until it
 * expires, which still refuses another automatic send of it. The wait ends with
 * {@link ACK_MARGIN_MS} of the lease left, so what follows the send keeps the
 * room reserved for it; the write is not cancelled, only no longer awaited.
 *
 * @param context - The ports, pairing and code.
 */
export async function recordSpent({ ports, connectionId, code }: SpentContext): Promise<void> {
  const writing = (async () => {
    await ports.markSpent?.({ connectionId, code });
  })();
  await settleWithin(writing, Math.max(0, ports.remainingMs() - ACK_MARGIN_MS));
}
