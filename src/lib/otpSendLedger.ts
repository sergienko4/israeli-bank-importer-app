/**
 * Persists the automatic-send decisions that must outlive a process.
 *
 * Two records live here:
 *
 * - A reservation, keyed by connection and request and by connection and code,
 *   records that the one automatic send for a request has been spent, and that
 *   the code it carries may have been offered to the importer. The in-memory pairing
 *   counter resets on every process start, and a headless task often runs in a
 *   fresh process, so the reservation must live beside the stored connection
 *   instead. Both keys are written by one read-modify-write: reserving only the
 *   request would let a second request claim the same code while the first
 *   request's POST was still in flight, or after a restart before it settled.
 * - A spent-code record, keyed by connection and code, keeps a code that may
 *   already have reached the bank from answering a later request. It lasts
 *   longer than the native stash TTL, so a twin that arrives later cannot
 *   outlive it.
 *
 * Both records are hashed before they reach SecureStore: the code itself is
 * never written. Every method fails closed — a record that cannot be read, a
 * corrupt file, or a missing connection, request or code is treated as already
 * reserved — except release, which can only widen the next opportunity after a
 * send that never started, and markSpent, whose failure still leaves the code
 * covered by its reservation.
 *
 * A request reservation is held for the ten-minute cap past the deadline it
 * was taken with; its code reservation for the cap plus the spent period from
 * the moment it is taken. A caller must select only a request whose `createdAt`
 * is not in the future and whose deadline is still ahead, cap its window from
 * that `createdAt`, and start the POST before that deadline. The request then
 * opened before the deadline and its window closes within the cap of opening;
 * the hold therefore outlasts any deadline the importer later extends for the same
 * request, even when the clock stepped back between the selection and the
 * reservation. A deadline more than the cap ahead is refused, which keeps the
 * request hold inside the code hold and means a POST starts within the cap of
 * its reservation. A process that dies between the POST and `markSpent` thus
 * leaves the code covered for at least as long after the POST as a recorded
 * spend would. The one assumption left is that the importer keeps a request's
 * id and `createdAt` stable: a later `createdAt` for the same id would move the
 * window past the reservation. That assumption is not checked here.
 *
 * Expired entries are pruned on every write, so a clock that steps back after
 * a prune would no longer see a record that is live again at that time. Each
 * file therefore keeps the latest expiry it has dropped, and while the clock is
 * behind it the file cannot answer: claims are refused and the spent record
 * reads as unknown.
 *
 * The read-modify-write is serialised in this process. SecureStore has no
 * compare-and-set, so two JavaScript runtimes can still race; the importer's
 * idempotency for one request remains the only cross-process fix.
 */
import * as Crypto from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';

import { MAX_EXPECTATION_MS } from './otpExpectedWindow';

/** Where the records live. */
export interface SendLedgerStorage {
  /** Reads one stored value, or null when absent. */
  readonly read: (key: string) => Promise<string | null>;
  /** Writes one stored value. */
  readonly write: (key: string, value: string) => Promise<void>;
}

/** The two SecureStore keys. */
const CLAIMS_KEY = 'otp.autoSend.claims.v1';
const SPENT_KEY = 'otp.spentCodes.v1';

/** The request window's cap; a request reservation is held this long past its deadline. */
const MAX_CLAIM_MS = MAX_EXPECTATION_MS;

/** How long a spent code is remembered; longer than the stash TTL. */
const SPENT_TTL_MS = 20 * 60_000;

/**
 * How long a code reservation is held from the moment it is taken.
 *
 * The reservation is the only record left when the process dies between the
 * POST and `markSpent`, so it covers a spent record's lifetime counted from the
 * latest moment a caller that keeps the deadline can start the POST: the end of
 * the cap. It also outlasts the
 * request reservation, which ends at most two caps after it is taken; release
 * relies on that to prove it still owns the code.
 */
const CODE_HOLD_MS = MAX_CLAIM_MS + SPENT_TTL_MS;

/** The serialised tail for read-modify-write calls in this runtime. */
let tail: Promise<void> = Promise.resolve();

/**
 * Runs one ledger operation after every earlier one has settled.
 * @param run - The operation.
 * @returns The operation's result.
 */
async function serial<T>(run: () => Promise<T>): Promise<T> {
  const result = tail.then(run, run);
  tail = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

/** One stored file: the request reservations and the code reservations. */
interface LedgerFile {
  /** Request reservations, keyed by a hash of connection and request id. */
  readonly requests: Record<string, number>;
  /** Code reservations, keyed by a hash of connection and code. */
  readonly codes: Record<string, number>;
  /** The latest expiry a prune has dropped; zero when nothing was dropped. */
  readonly forgotten: number;
}

/** The file an absent key stands for. */
const EMPTY_FILE: LedgerFile = { requests: {}, codes: {}, forgotten: 0 };

/**
 * Parses one entry map, rejecting anything that is not a number map.
 * @param value - The parsed map.
 * @returns The entries, or null when the shape is not one this ledger wrote.
 */
function parseEntries(value: unknown): Record<string, number> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const pairs = Object.entries(value);
  const valid = pairs.every(([, expiry]) => typeof expiry === 'number' && Number.isFinite(expiry));
  return valid ? Object.fromEntries(pairs) : null;
}

/**
 * Parses the latest dropped expiry, rejecting anything this ledger never wrote.
 * @param value - The parsed value; absent in a file written before it existed.
 * @returns The expiry, or null when the value is corrupt.
 */
function parseForgotten(value: unknown): number | null {
  if (value === undefined) return 0;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Parses a stored ledger. Null means corrupt, which must fail closed; only an
 * absent file is an empty ledger. Empty text is never written here, so it is
 * read as damage rather than as proof that nothing was sent.
 *
 * A file written before the code reservation or the dropped expiry existed
 * lacks that field. It is read as empty rather than rejected, so a claim taken
 * by an older version still blocks its request while the upgrade lands.
 * @param raw - The stored text.
 * @returns The file, or null when the file is corrupt.
 */
function parseFile(raw: string | null): LedgerFile | null {
  if (raw === null) {
    return EMPTY_FILE;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const file = parsed as { entries?: unknown; codes?: unknown; forgotten?: unknown };
    const requests = parseEntries(file.entries);
    const codes = file.codes === undefined ? {} : parseEntries(file.codes);
    const forgotten = parseForgotten(file.forgotten);
    if (requests === null || codes === null || forgotten === null) return null;
    return { requests, codes, forgotten };
  } catch {
    return null;
  }
}

/**
 * Drops entries whose expiry has passed.
 * @param entries - The stored entries.
 * @param now - The current time.
 * @returns The live entries.
 */
function prune(entries: Record<string, number>, now: number): Record<string, number> {
  return Object.fromEntries(Object.entries(entries).filter(([, expiry]) => expiry > now));
}

/**
 * Drops expired entries from a file, remembering the latest expiry dropped.
 * @param file - The stored file.
 * @param now - The current time.
 * @returns The file with only live entries.
 */
function pruneFile(file: LedgerFile, now: number): LedgerFile {
  const dropped = [...Object.values(file.requests), ...Object.values(file.codes)].filter(
    (expiry) => expiry <= now,
  );
  return {
    requests: prune(file.requests, now),
    codes: prune(file.codes, now),
    forgotten: Math.max(file.forgotten, ...dropped),
  };
}

/**
 * A stable, non-reversible key for one logical record.
 * @param value - The connection and request or code.
 * @returns The SHA-256 hex digest.
 */
async function hashKey(value: string): Promise<string> {
  return Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, value);
}

/** The storage and clock shared by the ledger helpers. */
interface LedgerContext {
  readonly storage: SendLedgerStorage;
  readonly now: () => number;
  /**
   * Code keys this runtime has reserved and not yet released or recorded as
   * spent. Each is added and removed in the same serialised turn as the write
   * that takes or gives back its reservation.
   */
  readonly sending: Set<string>;
}

/**
 * Reads, mutates and writes one ledger file. A corrupt file is left untouched
 * and reported as a failure.
 * @param context - The storage and clock.
 * @param key - The file key.
 * @param change - Returns null to leave the file untouched.
 * @returns Whether a write happened.
 */
async function mutate(
  context: LedgerContext,
  key: string,
  change: (file: LedgerFile, at: number) => LedgerFile | null,
): Promise<boolean> {
  const raw = await context.storage.read(key);
  const file = parseFile(raw);
  if (file === null) {
    return false;
  }
  const at = context.now();
  const next = change(pruneFile(file, at), at);
  if (next === null) {
    return false;
  }
  const stored = { entries: next.requests, codes: next.codes, forgotten: next.forgotten };
  await context.storage.write(key, JSON.stringify(stored));
  return true;
}

/**
 * Tells whether the spent record may name a code at a given time.
 * @param spent - The spent record.
 * @param codeKey - The code's digest.
 * @param at - The time every other check of the same claim uses.
 * @returns True when it does, or when the time is behind an expiry the record
 *   dropped.
 */
function mayBeSpent(spent: LedgerFile, codeKey: string, at: number): boolean {
  return at < spent.forgotten || Object.hasOwn(prune(spent.requests, at), codeKey);
}

/** One request whose automatic send is being reserved. */
export interface SendReservation {
  /** The pairing the code and request belong to. */
  readonly connectionId: string;
  /** The importer's id for the request. */
  readonly requestId: string;
  /** The code the send would submit. */
  readonly code: string;
  /** When the importer stops waiting. */
  readonly expiresAt: number;
}

/** One code offered to the importer. */
export interface CodeUse {
  /** The pairing the code belongs to. */
  readonly connectionId: string;
  /** The code read from the message. */
  readonly code: string;
}

/**
 * Reserves the one automatic send for a request and the one use of its code.
 *
 * Both keys are written together, so a request that starts while another
 * request's send for the same code is still in flight is refused: the code is
 * already reserved even though no answer has arrived. The request is held for
 * the cap past the deadline it was taken with, not only until that deadline.
 * The request opened before that deadline, so its window closes before the
 * hold does, and a deadline the importer later extends for the same request
 * cannot reopen it, even if the clock stepped back since the window was read. A
 * deadline more than the cap ahead is refused: a caller that caps the window
 * from a `createdAt` that is not in the future sees one only on a stepped-back
 * clock, and it would let the request hold outlast the code hold. The
 * code is held a spent period past the latest moment the POST can start, so it
 * stays covered even if the process dies before `markSpent`. A clock behind an
 * expiry the file has already dropped is refused: the dropped entry could be
 * one this claim would otherwise have to respect.
 *
 * @param context - The storage and clock.
 * @param input - The pairing, request, code and deadline.
 * @returns False when either key is already reserved, a send here is still
 *   running with the code, the code may be spent, an id is missing, the
 *   deadline cannot support a send, or the store failed.
 */
async function claimEntry(context: LedgerContext, input: SendReservation): Promise<boolean> {
  if (input.connectionId === '' || input.requestId === '' || input.code === '') {
    return false;
  }
  return serial(async () => {
    try {
      if (!Number.isFinite(input.expiresAt)) {
        return false;
      }
      const requestKey = await hashKey(`${input.connectionId}:${input.requestId}`);
      const codeKey = await hashKey(`${input.connectionId}:${input.code}`);
      // A send here that is still running may yet reach the importer, even
      // once its stored hold has lapsed, and its release must clear only its
      // own mark.
      if (context.sending.has(codeKey)) return false;
      // A send whose hold has lapsed can record the code between a caller's
      // own check and here. It is judged at the same time as the deadline, so
      // a clock step between reads cannot pass one check and fail the other.
      const spent = parseFile(await context.storage.read(SPENT_KEY));
      if (spent === null) return false;
      const taken = await mutate(context, CLAIMS_KEY, (file, at) => {
        // A deadline that has already passed cannot name a send worth making;
        // storing it would report a reservation that the next read prunes away.
        // One more than the cap ahead would let the request hold outlast the
        // code hold that release relies on.
        if (input.expiresAt <= at || input.expiresAt > at + MAX_CLAIM_MS) {
          return null;
        }
        if (at < file.forgotten || mayBeSpent(spent, codeKey, at)) {
          return null;
        }
        if (Object.hasOwn(file.requests, requestKey) || Object.hasOwn(file.codes, codeKey)) {
          return null;
        }
        return {
          requests: { ...file.requests, [requestKey]: input.expiresAt + MAX_CLAIM_MS },
          codes: { ...file.codes, [codeKey]: at + CODE_HOLD_MS },
          forgotten: file.forgotten,
        };
      });
      if (taken) context.sending.add(codeKey);
      return taken;
    } catch {
      return false;
    }
  });
}

/**
 * Drops one key from an entry map.
 * @param entries - The stored entries.
 * @param key - The key to drop.
 * @returns The entries without it.
 */
function without(entries: Record<string, number>, key: string): Record<string, number> {
  return Object.fromEntries(Object.entries(entries).filter(([stored]) => stored !== key));
}

/**
 * Releases a reservation after a send that never started.
 *
 * Both keys go together: nothing reached the importer, so neither the request
 * nor the code is spent. A code key carries no owner, so the live request key
 * is the proof of ownership: the code key outlasts it, and nothing else can
 * reserve the code while this send's hold on it is live. Once the request key
 * has lapsed, another send may already own the code, so nothing is released.
 * @param context - The storage and clock.
 * @param input - The pairing, request and code.
 */
async function releaseEntry(
  context: LedgerContext,
  input: Omit<SendReservation, 'expiresAt'>,
): Promise<void> {
  if (input.connectionId === '') {
    return;
  }
  await serial(async () => {
    let codeKey: string | undefined;
    try {
      const requestKey = await hashKey(`${input.connectionId}:${input.requestId}`);
      codeKey = await hashKey(`${input.connectionId}:${input.code}`);
      const released = codeKey;
      await mutate(context, CLAIMS_KEY, (file) =>
        Object.hasOwn(file.requests, requestKey)
          ? {
              ...file,
              requests: without(file.requests, requestKey),
              codes: without(file.codes, released),
            }
          : null,
      );
    } catch {
      // A reservation that cannot be released expires with the request; a
      // manual retry is still available.
    } finally {
      // Only once the stored hold is gone, or known to stay: a reader in
      // between would see the code as held by a send that died, and rule it out
      // just before it becomes a candidate again.
      if (codeKey !== undefined) context.sending.delete(codeKey);
    }
  });
}

/**
 * Records a code that may already have reached the importer.
 * @param context - The storage and clock.
 * @param input - The pairing and code.
 */
async function markSpentEntry(context: LedgerContext, input: CodeUse): Promise<void> {
  if (input.connectionId === '') {
    return;
  }
  await serial(async () => {
    try {
      const digest = await hashKey(`${input.connectionId}:${input.code}`);
      try {
        // A clock stepped back must not shorten a record already written.
        await mutate(context, SPENT_KEY, (file, at) => ({
          ...file,
          requests: {
            ...file.requests,
            [digest]: Math.max(file.requests[digest] ?? 0, at + SPENT_TTL_MS),
          },
        }));
      } finally {
        // Spent or not, its reservation now stands for a send that is over.
        context.sending.delete(digest);
      }
    } catch {
      // The code reservation taken before the send still covers it for a spent
      // period after the POST started, provided it started before its deadline.
    }
  });
}

/** Held codes to check against the spent record, for one pairing. */
export interface CodeBatch {
  /** The pairing the codes belong to. */
  readonly connectionId: string;
  /** The codes read from the held messages. */
  readonly codes: readonly string[];
}

/**
 * Reads which of a batch of codes may already have reached the importer.
 *
 * A code counts when it is recorded as spent, or reserved by a send this
 * runtime is no longer running: a process that dies between the POST and
 * `markSpent` leaves only the reservation, and offering that code again would
 * make a fresh one look ambiguous until the old message expired. A code this
 * runtime is still sending does not count. That send may yet give it back
 * unsent, and a caller that had ruled it out would then be choosing between
 * two answers while believing there was one. It counts once the send records
 * it as spent, so a code only ever moves from candidate to ruled out here.
 *
 * One read of each record answers the whole batch. An unreadable record answers
 * null rather than "all spent": a caller choosing between codes must not treat
 * a code it knows nothing about as ruled out, or a different code would look
 * like the only answer. A clock behind an expiry either record has already
 * dropped answers null too, as the dropped code would count again at that time.
 * @param context - The storage and clock.
 * @param input - The pairing and codes.
 * @returns The codes that count, or null when the id is missing, a
 *   record cannot be read, or the clock is behind an expiry it dropped.
 */
async function spentAmongEntry(
  context: LedgerContext,
  input: CodeBatch,
): Promise<ReadonlySet<string> | null> {
  if (input.connectionId === '') {
    return null;
  }
  return serial(async () => {
    try {
      const spent = parseFile(await context.storage.read(SPENT_KEY));
      const claims = parseFile(await context.storage.read(CLAIMS_KEY));
      const at = context.now();
      if (spent === null || claims === null) return null;
      if (at < spent.forgotten || at < claims.forgotten) return null;
      const held = Object.entries(prune(claims.codes, at)).filter(
        ([key]) => !context.sending.has(key),
      );
      const live = { ...prune(spent.requests, at), ...Object.fromEntries(held) };
      const digests = await Promise.all(
        input.codes.map((code) => hashKey(`${input.connectionId}:${code}`)),
      );
      return new Set(input.codes.filter((_, index) => Object.hasOwn(live, digests[index] ?? '')));
    } catch {
      return null;
    }
  });
}

/**
 * Reports whether a code may already have reached the importer, or is reserved
 * by a send this runtime is no longer running.
 * @param context - The storage and clock.
 * @param input - The pairing and code.
 * @returns True when spent, the id is missing, or the record cannot be read.
 */
async function isSpentEntry(context: LedgerContext, input: CodeUse): Promise<boolean> {
  const spent = await spentAmongEntry(context, {
    connectionId: input.connectionId,
    codes: [input.code],
  });
  return spent === null || spent.has(input.code);
}

/** The automatic-send ledger. */
export interface SendLedger {
  /**
   * Reserves the one automatic send for a request and the one use of its code;
   * false means either is already reserved.
   */
  readonly claim: (reservation: SendReservation) => Promise<boolean>;
  /** Releases both reservations after a send that never started. */
  readonly release: (reservation: Omit<SendReservation, 'expiresAt'>) => Promise<void>;
  /** Records a code that may already have reached the importer. */
  readonly markSpent: (use: CodeUse) => Promise<void>;
  /**
   * Reports whether a code may already have reached the importer, or is
   * reserved by a send this runtime is no longer running.
   */
  readonly isSpent: (use: CodeUse) => Promise<boolean>;
  /**
   * Reads the subset of a batch of codes `isSpent` would report; null when it
   * cannot be known.
   */
  readonly spentAmong: (batch: CodeBatch) => Promise<ReadonlySet<string> | null>;
}

/**
 * Builds a ledger over the given storage.
 * @param storage - The persisted store.
 * @param now - The clock, injected for tests.
 * @returns The ledger.
 */
export function createSendLedger(
  storage: SendLedgerStorage,
  now: () => number = Date.now,
): SendLedger {
  const context = { storage, now, sending: new Set<string>() };
  return {
    claim: (reservation) => claimEntry(context, reservation),
    release: (reservation) => releaseEntry(context, reservation),
    markSpent: (use) => markSpentEntry(context, use),
    isSpent: (use) => isSpentEntry(context, use),
    spentAmong: (batch) => spentAmongEntry(context, batch),
  };
}

/** The device ledger, backed by the OS secure store. */
export const deviceSendLedger: SendLedger = createSendLedger({
  read: (key) => SecureStore.getItemAsync(key),
  write: (key, value) => SecureStore.setItemAsync(key, value),
});
