/**
 * Persists the automatic-send decisions that must outlive a process.
 *
 * Two records live here:
 *
 * - A claim, keyed by connection and request, records that the one automatic
 *   send for a request has been spent. The in-memory pairing counter resets on
 *   every process start, and a headless task often runs in a fresh process, so
 *   the claim must live beside the stored connection instead.
 * - A spent-code record, keyed by connection and code, keeps a code that may
 *   already have reached the bank from answering a later request. It lasts
 *   longer than the native stash TTL, so a twin that arrives after the mark
 *   cannot outlive it.
 *
 * Both records are hashed before they reach SecureStore: the code itself is
 * never written. Every method fails closed — a record that cannot be read, a
 * corrupt file, or a missing connection or request id is treated as already
 * claimed — except release, which can only widen the next opportunity after a
 * send that never started, and markSpent, whose failure leaves a code reusable
 * by a later request but cannot reopen this request's claim.
 *
 * A claim is held for the full ten-minute cap from the moment it is taken. The
 * caller only passes a window anchored to a `createdAt` that is not in the
 * future, and the hold outlasts a deadline the importer later extends for the
 * same request. The one assumption left is that the importer keeps a request's
 * id and `createdAt` stable: a later `createdAt` for the same id would move the
 * window past the claim. That is recorded as a needs-validation item.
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

/** How long a claim is held from the moment it is taken, matching the window. */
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

/**
 * Parses the entries object, rejecting anything that is not a number map.
 * @param value - The parsed `entries` value.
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
 * @param raw - The stored text.
 * @returns The entries, or null when the file is corrupt.
 */
function parseFile(raw: string | null): Record<string, number> | null {
  if (raw === null || raw === '') {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    return parseEntries((parsed as { entries?: unknown }).entries);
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
  change: (entries: Record<string, number>, at: number) => Record<string, number> | null,
): Promise<boolean> {
  const raw = await context.storage.read(key);
  const entries = parseFile(raw);
  if (entries === null) {
    return false;
  }
  const at = context.now();
  const next = change(prune(entries, at), at);
  if (next === null) {
    return false;
  }
  await context.storage.write(key, JSON.stringify({ entries: next }));
  return true;
}

/** One request whose automatic send is being claimed. */
interface ClaimInput {
  readonly connectionId: string;
  readonly requestId: string;
  readonly expiresAt: number;
}

/**
 * Claims the one automatic send for a request.
 *
 * The claim is held for the full cap from the moment it is taken, not only
 * until the importer's current deadline. A deadline the importer later extends
 * for the same request therefore cannot reopen it; a shorter deadline costs at
 * most a same-id request being refused until the cap.
 *
 * @param context - The storage and clock.
 * @param input - The pairing, request and deadline.
 * @returns False when already claimed, the id is missing, the deadline cannot
 *   support a send, or the store failed.
 */
async function claimEntry(context: LedgerContext, input: ClaimInput): Promise<boolean> {
  if (input.connectionId === '' || input.requestId === '') {
    return false;
  }
  return serial(async () => {
    try {
      if (!Number.isFinite(input.expiresAt)) {
        return false;
      }
      const digest = await hashKey(`${input.connectionId}:${input.requestId}`);
      return await mutate(context, CLAIMS_KEY, (entries, at) => {
        // A deadline that has already passed cannot name a send worth making;
        // storing it would report a claim that the next read prunes away.
        if (input.expiresAt <= at || Object.hasOwn(entries, digest)) {
          return null;
        }
        return { ...entries, [digest]: at + MAX_CLAIM_MS };
      });
    } catch {
      return false;
    }
  });
}

/**
 * Releases a claim after a send that never started.
 * @param context - The storage and clock.
 * @param input - The pairing and request.
 */
async function releaseEntry(
  context: LedgerContext,
  input: Omit<ClaimInput, 'expiresAt'>,
): Promise<void> {
  if (input.connectionId === '') {
    return;
  }
  await serial(async () => {
    try {
      const digest = await hashKey(`${input.connectionId}:${input.requestId}`);
      await mutate(context, CLAIMS_KEY, (entries) => {
        if (!Object.hasOwn(entries, digest)) {
          return null;
        }
        return Object.fromEntries(Object.entries(entries).filter(([key]) => key !== digest));
      });
    } catch {
      // A claim that cannot be released expires with the request; a manual
      // retry is still available.
    }
  });
}

/** One submitted code. */
interface CodeInput {
  readonly connectionId: string;
  readonly code: string;
}

/**
 * Records a code that may already have reached the importer.
 * @param context - The storage and clock.
 * @param input - The pairing and code.
 */
async function markSpentEntry(context: LedgerContext, input: CodeInput): Promise<void> {
  if (input.connectionId === '') {
    return;
  }
  await serial(async () => {
    try {
      const digest = await hashKey(`${input.connectionId}:${input.code}`);
      await mutate(context, SPENT_KEY, (entries, at) => ({
        ...entries,
        [digest]: at + SPENT_TTL_MS,
      }));
    } catch {
      // The code still expires with the stash; the request claim already stops a
      // second automatic send for this request.
    }
  });
}

/**
 * Reports whether a code may already have reached the importer.
 * @param context - The storage and clock.
 * @param input - The pairing and code.
 * @returns True when spent, the id is missing, or the record cannot be read.
 */
async function isSpentEntry(context: LedgerContext, input: CodeInput): Promise<boolean> {
  if (input.connectionId === '') {
    return true;
  }
  return serial(async () => {
    try {
      const digest = await hashKey(`${input.connectionId}:${input.code}`);
      const raw = await context.storage.read(SPENT_KEY);
      const entries = parseFile(raw);
      if (entries === null) {
        return true;
      }
      return Object.hasOwn(prune(entries, context.now()), digest);
    } catch {
      return true;
    }
  });
}

/** The automatic-send ledger. */
export interface SendLedger {
  /** Claims the one automatic send for a request; false means already spent. */
  readonly claim: (connectionId: string, requestId: string, expiresAt: number) => Promise<boolean>;
  /** Releases a claim after a send that never started. */
  readonly release: (connectionId: string, requestId: string) => Promise<void>;
  /** Records a code that may already have reached the importer. */
  readonly markSpent: (connectionId: string, code: string) => Promise<void>;
  /** Reports whether a code may already have reached the importer. */
  readonly isSpent: (connectionId: string, code: string) => Promise<boolean>;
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
    claim: (connectionId, requestId, expiresAt) =>
      claimEntry(context, { connectionId, requestId, expiresAt }),
    release: (connectionId, requestId) => releaseEntry(context, { connectionId, requestId }),
    markSpent: (connectionId, code) => markSpentEntry(context, { connectionId, code }),
    isSpent: (connectionId, code) => isSpentEntry(context, { connectionId, code }),
  };
}

/** The device ledger, backed by the OS secure store. */
export const deviceSendLedger: SendLedger = createSendLedger({
  read: (key) => SecureStore.getItemAsync(key),
  write: (key, value) => SecureStore.setItemAsync(key, value),
});
