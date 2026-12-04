/**
 * Persists the automatic-send decisions that must outlive a process.
 *
 * Two records live here:
 *
 * - A reservation, keyed by connection and request and by connection and code,
 *   records that the one automatic send for a request has been spent, and that
 *   the code it carries has been offered to the importer. The in-memory pairing
 *   counter resets on every process start, and a headless task often runs in a
 *   fresh process, so the reservation must live beside the stored connection
 *   instead. Both keys are written by one read-modify-write: reserving only the
 *   request would let a second request claim the same code while the first
 *   request's POST was still in flight, or after a restart before it settled.
 * - A spent-code record, keyed by connection and code, keeps a code that may
 *   already have reached the bank from answering a later request. It lasts
 *   longer than the reservation and than the native stash TTL, so a twin that
 *   arrives after the reservation lapses cannot outlive it.
 *
 * Both records are hashed before they reach SecureStore: the code itself is
 * never written. Every method fails closed — a record that cannot be read, a
 * corrupt file, or a missing connection, request or code is treated as already
 * reserved — except release, which can only widen the next opportunity after a
 * send that never started, and markSpent, whose failure leaves a code reusable
 * by a later request but cannot reopen this request's reservation.
 *
 * A reservation is held for the full ten-minute cap from the moment it is taken.
 * The caller only passes a window anchored to a `createdAt` that is not in the
 * future, and the hold outlasts a deadline the importer later extends for the
 * same request. The one assumption left is that the importer keeps a request's
 * id and `createdAt` stable: a later `createdAt` for the same id would move the
 * window past the reservation. That is recorded as a needs-validation item.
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

/** How long a reservation is held from the moment it is taken, matching the window. */
const MAX_CLAIM_MS = MAX_EXPECTATION_MS;

/** How long a spent code is remembered; longer than the stash TTL. */
const SPENT_TTL_MS = 20 * 60_000;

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
}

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
 * Parses a stored ledger. Null means corrupt, which must fail closed; an empty
 * or absent file is an empty ledger.
 *
 * A file written before the code reservation existed has no `codes` map. It is
 * read as an empty one rather than rejected, so a claim taken by an older
 * version still blocks its request while the upgrade lands.
 * @param raw - The stored text.
 * @returns The file, or null when the file is corrupt.
 */
function parseFile(raw: string | null): LedgerFile | null {
  if (raw === null || raw === '') {
    return { requests: {}, codes: {} };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const file = parsed as { entries?: unknown; codes?: unknown };
    const requests = parseEntries(file.entries);
    if (requests === null) return null;
    if (file.codes === undefined) return { requests, codes: {} };
    const codes = parseEntries(file.codes);
    return codes === null ? null : { requests, codes };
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
  const next = change({ requests: prune(file.requests, at), codes: prune(file.codes, at) }, at);
  if (next === null) {
    return false;
  }
  await context.storage.write(key, JSON.stringify({ entries: next.requests, codes: next.codes }));
  return true;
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
 * already reserved even though no answer has arrived. The reservation is held
 * for the full cap from the moment it is taken, not only until the importer's
 * current deadline. A deadline the importer later extends for the same request
 * therefore cannot reopen it; a shorter deadline costs at most a same-id
 * request being refused until the cap.
 *
 * @param context - The storage and clock.
 * @param input - The pairing, request, code and deadline.
 * @returns False when either key is already reserved, an id is missing, the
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
      return await mutate(context, CLAIMS_KEY, (file, at) => {
        // A deadline that has already passed cannot name a send worth making;
        // storing it would report a reservation that the next read prunes away.
        if (input.expiresAt <= at) {
          return null;
        }
        if (Object.hasOwn(file.requests, requestKey) || Object.hasOwn(file.codes, codeKey)) {
          return null;
        }
        const until = at + MAX_CLAIM_MS;
        return {
          requests: { ...file.requests, [requestKey]: until },
          codes: { ...file.codes, [codeKey]: until },
        };
      });
    } catch {
      return false;
    }
  });
}

/**
 * Releases a reservation after a send that never started.
 *
 * Both keys go together: nothing reached the importer, so neither the request
 * nor the code is spent. Called only for the send that took them, so it cannot
 * remove a reservation another send owns.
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
    try {
      const requestKey = await hashKey(`${input.connectionId}:${input.requestId}`);
      const codeKey = await hashKey(`${input.connectionId}:${input.code}`);
      await mutate(context, CLAIMS_KEY, (file) => {
        const ownsRequest = Object.hasOwn(file.requests, requestKey);
        const ownsCode = Object.hasOwn(file.codes, codeKey);
        if (!ownsRequest && !ownsCode) {
          return null;
        }
        const drop = (entries: Record<string, number>, key: string): Record<string, number> =>
          Object.fromEntries(Object.entries(entries).filter(([stored]) => stored !== key));
        return {
          requests: ownsRequest ? drop(file.requests, requestKey) : file.requests,
          codes: ownsCode ? drop(file.codes, codeKey) : file.codes,
        };
      });
    } catch {
      // A reservation that cannot be released expires with the request; a
      // manual retry is still available.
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
      await mutate(context, SPENT_KEY, (file, at) => ({
        requests: { ...file.requests, [digest]: at + SPENT_TTL_MS },
        codes: file.codes,
      }));
    } catch {
      // The code still expires with the stash; the request reservation already
      // stops a second automatic send for this request.
    }
  });
}

/**
 * Reports whether a code may already have reached the importer.
 * @param context - The storage and clock.
 * @param input - The pairing and code.
 * @returns True when spent, the id is missing, or the record cannot be read.
 */
async function isSpentEntry(context: LedgerContext, input: CodeUse): Promise<boolean> {
  if (input.connectionId === '') {
    return true;
  }
  return serial(async () => {
    try {
      const digest = await hashKey(`${input.connectionId}:${input.code}`);
      const raw = await context.storage.read(SPENT_KEY);
      const file = parseFile(raw);
      if (file === null) {
        return true;
      }
      return Object.hasOwn(prune(file.requests, context.now()), digest);
    } catch {
      return true;
    }
  });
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
  /** Reports whether a code may already have reached the importer. */
  readonly isSpent: (use: CodeUse) => Promise<boolean>;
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
  const context = { storage, now };
  return {
    claim: (reservation) => claimEntry(context, reservation),
    release: (reservation) => releaseEntry(context, reservation),
    markSpent: (use) => markSpentEntry(context, use),
    isSpent: (use) => isSpentEntry(context, use),
  };
}

/** The device ledger, backed by the OS secure store. */
export const deviceSendLedger: SendLedger = createSendLedger({
  read: (key) => SecureStore.getItemAsync(key),
  write: (key, value) => SecureStore.setItemAsync(key, value),
});
