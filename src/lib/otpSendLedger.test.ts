/**
 * The persisted automatic-send ledger.
 *
 * The reservation must survive a process restart, so it cannot live in the
 * in-memory pairing counter; the spent-code record must keep a code that may
 * already have reached the bank from answering a later request.
 *
 * The code is reserved with the request, in the same write. A request-only
 * claim would let a second request send the same code while the first request's
 * POST was still in flight, or after a restart before it settled, and a bank
 * grants only a handful of attempts.
 */
import { createSendLedger, type SendLedgerStorage } from './otpSendLedger';

/**
 * A non-reversible stand-in for SHA-256, so the stored key never contains the
 * code verbatim.
 * @param data - The value to hash.
 * @returns A short hex digest.
 */
function mockDigest(data: string): string {
  let hash = 2_166_136_261;
  for (const character of data) {
    hash ^= character.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16_777_619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

jest.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
  digestStringAsync: (_algorithm: string, data: string) => Promise.resolve(mockDigest(data)),
}));

const NOW = 1_700_000_000_000;
const MINUTE = 60_000;
const CODE = '123456';
const OTHER_CODE = '654321';
const RESERVED = { connectionId: 'pair-1', requestId: 'req-1', code: CODE };

/** A storage map for one test. */
class MemoryStorage implements SendLedgerStorage {
  readonly values = new Map<string, string>();

  read = (key: string): Promise<string | null> => Promise.resolve(this.values.get(key) ?? null);

  write = (key: string, value: string): Promise<void> => {
    this.values.set(key, value);
    return Promise.resolve();
  };
}

describe('createSendLedger', () => {
  let storage: MemoryStorage;
  let now: number;
  let ledger: ReturnType<typeof createSendLedger>;

  beforeEach(() => {
    storage = new MemoryStorage();
    now = NOW;
    ledger = createSendLedger(storage, () => now);
  });

  it('reserves one automatic send per connection and request', async () => {
    await expect(
      ledger.claim({
        connectionId: 'pair-1',
        requestId: 'req-1',
        code: CODE,
        expiresAt: NOW + MINUTE,
      }),
    ).resolves.toBe(true);
    await expect(
      ledger.claim({
        connectionId: 'pair-1',
        requestId: 'req-1',
        code: OTHER_CODE,
        expiresAt: NOW + MINUTE,
      }),
    ).resolves.toBe(false);
    await expect(
      ledger.claim({
        connectionId: 'pair-1',
        requestId: 'req-2',
        code: OTHER_CODE,
        expiresAt: NOW + MINUTE,
      }),
    ).resolves.toBe(true);
    await expect(
      ledger.claim({
        connectionId: 'pair-2',
        requestId: 'req-1',
        code: CODE,
        expiresAt: NOW + MINUTE,
      }),
    ).resolves.toBe(true);
  });

  it('reserves the code too, so a second request cannot send it again', async () => {
    // The first request's POST may still be in flight, or the process may have
    // restarted before it settled. Either way the code has been offered.
    await expect(
      ledger.claim({
        connectionId: 'pair-1',
        requestId: 'req-1',
        code: CODE,
        expiresAt: NOW + MINUTE,
      }),
    ).resolves.toBe(true);
    await expect(
      ledger.claim({
        connectionId: 'pair-1',
        requestId: 'req-2',
        code: CODE,
        expiresAt: NOW + MINUTE,
      }),
    ).resolves.toBe(false);
    await expect(
      ledger.claim({
        connectionId: 'pair-2',
        requestId: 'req-2',
        code: CODE,
        expiresAt: NOW + MINUTE,
      }),
    ).resolves.toBe(true);
  });

  it('releases both reservations after a send that never started', async () => {
    await expect(
      ledger.claim({
        connectionId: 'pair-1',
        requestId: 'req-1',
        code: CODE,
        expiresAt: NOW + MINUTE,
      }),
    ).resolves.toBe(true);
    await ledger.release({ connectionId: 'pair-1', requestId: 'req-1', code: CODE });
    await expect(
      ledger.claim({
        connectionId: 'pair-1',
        requestId: 'req-1',
        code: CODE,
        expiresAt: NOW + MINUTE,
      }),
    ).resolves.toBe(true);
  });

  it('leaves another send’s reservations alone when releasing', async () => {
    await expect(
      ledger.claim({
        connectionId: 'pair-1',
        requestId: 'req-1',
        code: CODE,
        expiresAt: NOW + MINUTE,
      }),
    ).resolves.toBe(true);
    await ledger.release({ connectionId: 'pair-1', requestId: 'req-2', code: OTHER_CODE });
    await expect(
      ledger.claim({
        connectionId: 'pair-1',
        requestId: 'req-1',
        code: OTHER_CODE,
        expiresAt: NOW + MINUTE,
      }),
    ).resolves.toBe(false);
  });

  it('lets a reservation expire with the request window', async () => {
    await expect(
      ledger.claim({
        connectionId: 'pair-1',
        requestId: 'req-1',
        code: CODE,
        expiresAt: NOW + MINUTE,
      }),
    ).resolves.toBe(true);
    now += 11 * MINUTE;
    await expect(
      ledger.claim({
        connectionId: 'pair-1',
        requestId: 'req-1',
        code: OTHER_CODE,
        expiresAt: now + MINUTE,
      }),
    ).resolves.toBe(true);
  });

  it('holds a reservation until one millisecond before the cap past its deadline', async () => {
    await expect(
      ledger.claim({
        connectionId: 'pair-1',
        requestId: 'req-1',
        code: CODE,
        expiresAt: NOW + 10 * MINUTE,
      }),
    ).resolves.toBe(true);
    now += 20 * MINUTE - 1;
    await expect(
      ledger.claim({
        connectionId: 'pair-1',
        requestId: 'req-1',
        code: OTHER_CODE,
        expiresAt: now + MINUTE,
      }),
    ).resolves.toBe(false);
    now += 1;
    // The stored cap is pruned at the instant it is reached, so a new window
    // starts clear.
    await expect(
      ledger.claim({
        connectionId: 'pair-1',
        requestId: 'req-1',
        code: OTHER_CODE,
        expiresAt: now + MINUTE,
      }),
    ).resolves.toBe(true);
  });

  it('holds the full cap even when the importer later extends the deadline', async () => {
    // A reservation must not end with the deadline it first saw: the same
    // request id coming back with a later deadline would otherwise get a second
    // send.
    await expect(
      ledger.claim({
        connectionId: 'pair-1',
        requestId: 'req-1',
        code: CODE,
        expiresAt: NOW + MINUTE,
      }),
    ).resolves.toBe(true);
    now += 2 * MINUTE;
    await expect(
      ledger.claim({
        connectionId: 'pair-1',
        requestId: 'req-1',
        code: OTHER_CODE,
        expiresAt: NOW + 9 * MINUTE,
      }),
    ).resolves.toBe(false);
  });

  it('covers a deadline extended after the clock stepped back', async () => {
    // The request opened at NOW + 1 minute with a two-minute deadline, and the
    // clock stepped back a minute before the reservation. The importer may
    // still extend the deadline to ten minutes after opening.
    const reserve = (code: string, expiresAt: number): Promise<boolean> =>
      ledger.claim({ connectionId: 'pair-1', requestId: 'req-1', code, expiresAt });
    await expect(reserve(CODE, NOW + 3 * MINUTE)).resolves.toBe(true);
    now = NOW + 10 * MINUTE + 30_000;
    await expect(reserve(OTHER_CODE, NOW + 11 * MINUTE)).resolves.toBe(false);
  });

  it.each([
    ['a clock stepped back a minute since the window was read', NOW + 11 * MINUTE],
    ['a deadline far away', NOW + 24 * 60 * MINUTE],
  ])('refuses a deadline its hold cannot cover: %s', async (_label, expiresAt) => {
    // A window lasts at most ten minutes, so a deadline further ahead means a
    // stepped-back clock. A POST that late would leave the code covered for
    // less than a spent period.
    await expect(
      ledger.claim({ connectionId: 'pair-1', requestId: 'req-1', code: CODE, expiresAt }),
    ).resolves.toBe(false);
    await expect(
      ledger.claim({
        connectionId: 'pair-1',
        requestId: 'req-1',
        code: CODE,
        expiresAt: NOW + 10 * MINUTE,
      }),
    ).resolves.toBe(true);
  });

  it('holds the code a spent period past the latest moment its POST can start', async () => {
    // A process can die after the POST and before markSpent. The reservation
    // is then the only record that the code was offered, and the POST may have
    // started as late as the end of the ten-minute cap, so it must cover the
    // code for a recorded spend's twenty minutes after that.
    const died = createSendLedger(storage, () => now);
    await expect(
      died.claim({
        connectionId: 'pair-1',
        requestId: 'req-1',
        code: CODE,
        expiresAt: now + MINUTE,
      }),
    ).resolves.toBe(true);
    const reserve = (requestId: string): Promise<boolean> =>
      ledger.claim({ connectionId: 'pair-1', requestId, code: CODE, expiresAt: now + MINUTE });
    now = NOW + 30 * MINUTE - 1;
    await expect(reserve('req-2')).resolves.toBe(false);
    now += 1;
    await expect(reserve('req-2')).resolves.toBe(true);
  });

  it('releases nothing once its request hold has lapsed', async () => {
    // The code key names no owner. After the first hold lapses, a later send
    // may own the code, and a late release must not hand it to a third.
    const stalled = createSendLedger(storage, () => now);
    await expect(stalled.claim({ ...RESERVED, expiresAt: now + MINUTE })).resolves.toBe(true);
    const reserve = (requestId: string): Promise<boolean> =>
      ledger.claim({ connectionId: 'pair-1', requestId, code: CODE, expiresAt: now + MINUTE });
    now = NOW + 30 * MINUTE;
    await expect(reserve('req-2')).resolves.toBe(true);
    await stalled.release(RESERVED);
    await expect(reserve('req-3')).resolves.toBe(false);
  });

  it('refuses a code recorded as spent after the caller last checked it', async () => {
    // The first send's hold has lapsed, so only the spent record it writes
    // between the second caller's check and its claim says the code was used.
    await expect(ledger.claim({ ...RESERVED, expiresAt: now + MINUTE })).resolves.toBe(true);
    now = NOW + 30 * MINUTE;
    await expect(ledger.isSpent(RESERVED)).resolves.toBe(false);
    await ledger.markSpent(RESERVED);

    await expect(
      ledger.claim({ ...RESERVED, requestId: 'req-2', expiresAt: now + MINUTE }),
    ).resolves.toBe(false);
  });

  it('judges the spent record at the time the claim is taken', async () => {
    // The clock steps back while the claims file is read. A spent entry judged
    // before the step would look expired at a time it still names the code.
    const expiry = NOW + 5 * MINUTE;
    const entries = { [mockDigest(`pair-1:${CODE}`)]: expiry };
    storage.values.set('otp.spentCodes.v1', JSON.stringify({ entries }));
    now = expiry + 1000;
    const read = storage.read;
    jest.spyOn(storage, 'read').mockImplementation((key) => {
      if (key === 'otp.autoSend.claims.v1') now = expiry - 1000;
      return read(key);
    });

    const claim = ledger.claim({ ...RESERVED, expiresAt: expiry + MINUTE });
    await expect(claim).resolves.toBe(false);
  });

  it('refuses a code this process is still sending after its stored hold lapses', async () => {
    // That send may still reach the importer. A second send of the code would
    // spend another attempt, and the first one's release would clear the
    // second one's mark, so its reservation would read as left by a dead send.
    const reserve = (requestId: string): Promise<boolean> =>
      ledger.claim({ connectionId: 'pair-1', requestId, code: CODE, expiresAt: now + MINUTE });
    await expect(reserve('req-1')).resolves.toBe(true);
    now = NOW + 30 * MINUTE;
    await expect(reserve('req-2')).resolves.toBe(false);
    await ledger.release(RESERVED);
    await expect(reserve('req-2')).resolves.toBe(true);
  });

  it('remembers a spent code without storing it verbatim', async () => {
    await ledger.markSpent({ connectionId: 'pair-1', code: CODE });
    await expect(ledger.isSpent({ connectionId: 'pair-1', code: CODE })).resolves.toBe(true);
    await expect(ledger.isSpent({ connectionId: 'pair-1', code: OTHER_CODE })).resolves.toBe(false);
    const stored = [...storage.values.values()].join('\n');
    expect(stored).not.toContain(CODE);
  });

  it('keeps a spent code past the stash TTL and forgets it later', async () => {
    await ledger.markSpent({ connectionId: 'pair-1', code: CODE });
    now += 11 * MINUTE;
    await expect(ledger.isSpent({ connectionId: 'pair-1', code: CODE })).resolves.toBe(true);
    now += 10 * MINUTE;
    await expect(ledger.isSpent({ connectionId: 'pair-1', code: CODE })).resolves.toBe(false);
  });

  it('refuses a claim while the clock is behind an expiry a prune dropped', async () => {
    // A later claim pruned req-1's holds. With the clock back at a time they
    // covered, req-1 is open again and the file no longer remembers it.
    const claim = (requestId: string, code: string): Promise<boolean> =>
      ledger.claim({ connectionId: 'pair-1', requestId, code, expiresAt: now + 5 * MINUTE });
    await expect(claim('req-1', CODE)).resolves.toBe(true);
    now = NOW + 31 * MINUTE;
    await expect(claim('req-2', OTHER_CODE)).resolves.toBe(true);
    now = NOW + MINUTE;
    await expect(claim('req-1', '111111')).resolves.toBe(false);
    now = NOW + 30 * MINUTE - 1;
    await expect(claim('req-3', '222222')).resolves.toBe(false);
    now += 1;
    await expect(claim('req-3', '222222')).resolves.toBe(true);
  });

  it('reads the spent record as unknown while the clock is behind a dropped code', async () => {
    const among = (): Promise<ReadonlySet<string> | null> =>
      ledger.spentAmong({ connectionId: 'pair-1', codes: [CODE] });
    await ledger.markSpent({ connectionId: 'pair-1', code: CODE });
    now = NOW + 21 * MINUTE;
    await ledger.markSpent({ connectionId: 'pair-1', code: OTHER_CODE });
    now = NOW + 5 * MINUTE;
    await expect(among()).resolves.toBeNull();
    now = NOW + 20 * MINUTE;
    await expect(among()).resolves.toEqual(new Set());
  });

  it('keeps the later expiry when a code is spent again after the clock stepped back', async () => {
    now = NOW + 10 * MINUTE;
    await ledger.markSpent({ connectionId: 'pair-1', code: CODE });
    now = NOW;
    await ledger.markSpent({ connectionId: 'pair-1', code: CODE });
    now = NOW + 30 * MINUTE - 1;
    await expect(ledger.isSpent({ connectionId: 'pair-1', code: CODE })).resolves.toBe(true);
  });

  it('counts a code that a process which has since died left reserved', async () => {
    // A process that dies between the POST and markSpent leaves only this.
    const died = createSendLedger(storage, () => now);
    const reservation = { connectionId: 'pair-1', requestId: 'req-1', code: CODE };
    await expect(died.claim({ ...reservation, expiresAt: NOW + MINUTE })).resolves.toBe(true);

    const among = ledger.spentAmong({ connectionId: 'pair-1', codes: [CODE, OTHER_CODE] });
    await expect(among).resolves.toEqual(new Set([CODE]));
    await expect(ledger.isSpent({ connectionId: 'pair-1', code: CODE })).resolves.toBe(true);
  });

  it('leaves a code this process is still sending among the candidates', async () => {
    // The send may give it back unsent, so ruling it out now could leave
    // another code looking like the only answer moments before it is not.
    const reservation = { connectionId: 'pair-1', requestId: 'req-1', code: CODE };
    const among = (): Promise<ReadonlySet<string> | null> =>
      ledger.spentAmong({ connectionId: 'pair-1', codes: [CODE, OTHER_CODE] });
    await expect(ledger.claim({ ...reservation, expiresAt: NOW + MINUTE })).resolves.toBe(true);
    await expect(among()).resolves.toEqual(new Set());

    await ledger.markSpent({ connectionId: 'pair-1', code: CODE });
    await expect(among()).resolves.toEqual(new Set([CODE]));
  });

  it.each([
    ['give back', (use: typeof RESERVED) => ledger.release(use)],
    ['record as spent', (use: typeof RESERVED) => ledger.markSpent(use)],
  ])('rules out a code a send could not %s', async (_label, finish) => {
    // The stored hold outlives the send that took it, exactly as if it died.
    await expect(ledger.claim({ ...RESERVED, expiresAt: NOW + MINUTE })).resolves.toBe(true);
    jest.spyOn(storage, 'write').mockRejectedValueOnce(new Error('keystore unavailable'));
    await finish(RESERVED);

    const among = ledger.spentAmong({ connectionId: 'pair-1', codes: [CODE] });
    await expect(among).resolves.toEqual(new Set([CODE]));
  });

  it.each([
    ['unreadable', '{not json'],
    ['behind its dropped expiry', JSON.stringify({ entries: {}, forgotten: NOW + 1 })],
  ])('reads spent codes as unknown when the claims file is %s', async (_label, raw) => {
    storage.values.set('otp.autoSend.claims.v1', raw);
    await expect(ledger.spentAmong({ connectionId: 'pair-1', codes: [CODE] })).resolves.toBeNull();
  });

  it('keeps both reservations across a process restart', async () => {
    await expect(
      ledger.claim({
        connectionId: 'pair-1',
        requestId: 'req-1',
        code: CODE,
        expiresAt: NOW + MINUTE,
      }),
    ).resolves.toBe(true);
    const restarted = createSendLedger(storage, () => now);
    await expect(
      restarted.claim({
        connectionId: 'pair-1',
        requestId: 'req-1',
        code: CODE,
        expiresAt: NOW + MINUTE,
      }),
    ).resolves.toBe(false);
    await expect(
      restarted.claim({
        connectionId: 'pair-1',
        requestId: 'req-2',
        code: CODE,
        expiresAt: NOW + MINUTE,
      }),
    ).resolves.toBe(false);
  });

  it('lets exactly one of two concurrent claims win', async () => {
    const [first, second] = await Promise.all([
      ledger.claim({
        connectionId: 'pair-1',
        requestId: 'req-1',
        code: CODE,
        expiresAt: NOW + MINUTE,
      }),
      ledger.claim({
        connectionId: 'pair-1',
        requestId: 'req-1',
        code: CODE,
        expiresAt: NOW + MINUTE,
      }),
    ]);
    expect([first, second].sort()).toEqual([false, true]);
  });

  it('lets exactly one of two concurrent claims for the same code win', async () => {
    const [first, second] = await Promise.all([
      ledger.claim({
        connectionId: 'pair-1',
        requestId: 'req-1',
        code: CODE,
        expiresAt: NOW + MINUTE,
      }),
      ledger.claim({
        connectionId: 'pair-1',
        requestId: 'req-2',
        code: CODE,
        expiresAt: NOW + MINUTE,
      }),
    ]);
    expect([first, second].sort()).toEqual([false, true]);
  });

  it('fails closed when the claims file is corrupt', async () => {
    storage.values.set('otp.autoSend.claims.v1', '{not json');
    await expect(ledger.claim({ ...RESERVED, expiresAt: NOW + MINUTE })).resolves.toBe(false);
  });

  it('fails closed when the code reservations are corrupt', async () => {
    storage.values.set(
      'otp.autoSend.claims.v1',
      JSON.stringify({ entries: {}, codes: { a: 'soon' } }),
    );
    await expect(ledger.claim({ ...RESERVED, expiresAt: NOW + MINUTE })).resolves.toBe(false);
  });

  it('fails closed when the dropped expiry is corrupt', async () => {
    const stored = JSON.stringify({ entries: {}, codes: {}, forgotten: 'soon' });
    storage.values.set('otp.autoSend.claims.v1', stored);
    storage.values.set('otp.spentCodes.v1', stored);
    await expect(ledger.claim({ ...RESERVED, expiresAt: NOW + MINUTE })).resolves.toBe(false);
    await expect(ledger.isSpent({ connectionId: 'pair-1', code: CODE })).resolves.toBe(true);
  });

  it('reads a file written before code reservations as an empty code map', async () => {
    // An older version stored only request claims. It still has to block that
    // request after the upgrade.
    storage.values.set(
      'otp.autoSend.claims.v1',
      JSON.stringify({ entries: { [mockDigest('pair-1:req-1')]: NOW + MINUTE } }),
    );
    await expect(
      ledger.claim({
        connectionId: 'pair-1',
        requestId: 'req-1',
        code: CODE,
        expiresAt: NOW + MINUTE,
      }),
    ).resolves.toBe(false);
    await expect(
      ledger.claim({
        connectionId: 'pair-1',
        requestId: 'req-2',
        code: CODE,
        expiresAt: NOW + MINUTE,
      }),
    ).resolves.toBe(true);
  });

  it.each([
    ['corrupt', '[]'],
    ['behind its dropped expiry', JSON.stringify({ entries: {}, forgotten: NOW + 1 })],
  ])('fails closed when the spent file is %s', async (_label, raw) => {
    storage.values.set('otp.spentCodes.v1', raw);
    await expect(ledger.isSpent({ connectionId: 'pair-1', code: CODE })).resolves.toBe(true);
    await expect(ledger.claim({ ...RESERVED, expiresAt: NOW + MINUTE })).resolves.toBe(false);
  });

  it('refuses a claim when the claims file is empty text', async () => {
    // The ledger never writes empty text, so it cannot prove nothing was sent.
    storage.values.set('otp.autoSend.claims.v1', '');
    await expect(ledger.claim({ ...RESERVED, expiresAt: NOW + MINUTE })).resolves.toBe(false);
  });

  it('treats a code as spent when the spent file is empty text', async () => {
    storage.values.set('otp.spentCodes.v1', '');
    await expect(ledger.isSpent({ connectionId: 'pair-1', code: CODE })).resolves.toBe(true);
  });

  it('reads the spent subset of a batch in one pass', async () => {
    await ledger.markSpent({ connectionId: 'pair-1', code: CODE });
    const read = jest.spyOn(storage, 'read');
    const spent = await ledger.spentAmong({ connectionId: 'pair-1', codes: [CODE, OTHER_CODE] });
    expect(spent).toEqual(new Set([CODE]));
    expect(read.mock.calls.filter(([key]) => key === 'otp.spentCodes.v1')).toHaveLength(1);
    await expect(ledger.spentAmong({ connectionId: 'pair-2', codes: [CODE] })).resolves.toEqual(
      new Set(),
    );
  });

  it.each([
    ['the record is corrupt', 'pair-1', '[]'],
    ['the record is empty text', 'pair-1', ''],
    ['the pairing is unknown', '', null],
  ])('answers a batch with null when %s', async (_label, connectionId, stored) => {
    // Null, not "all spent": a caller choosing between codes must not rule
    // out a code it knows nothing about.
    if (stored !== null) storage.values.set('otp.spentCodes.v1', stored);
    await expect(ledger.spentAmong({ connectionId, codes: [CODE] })).resolves.toBeNull();
  });

  it('refuses an automatic send it cannot attribute to a pairing', async () => {
    await expect(
      ledger.claim({ connectionId: '', requestId: 'req-1', code: CODE, expiresAt: NOW + MINUTE }),
    ).resolves.toBe(false);
    await expect(ledger.isSpent({ connectionId: '', code: CODE })).resolves.toBe(true);
  });

  it('refuses a claim with no request id', async () => {
    await expect(
      ledger.claim({ connectionId: 'pair-1', requestId: '', code: CODE, expiresAt: NOW + MINUTE }),
    ).resolves.toBe(false);
  });

  it('refuses a claim with no code', async () => {
    await expect(
      ledger.claim({
        connectionId: 'pair-1',
        requestId: 'req-1',
        code: '',
        expiresAt: NOW + MINUTE,
      }),
    ).resolves.toBe(false);
  });

  it('refuses a claim whose deadline has passed or is not a number', async () => {
    await expect(
      ledger.claim({ connectionId: 'pair-1', requestId: 'req-1', code: CODE, expiresAt: NOW - 1 }),
    ).resolves.toBe(false);
    await expect(
      ledger.claim({
        connectionId: 'pair-1',
        requestId: 'req-1',
        code: CODE,
        expiresAt: Number.NaN,
      }),
    ).resolves.toBe(false);
  });

  it('fails closed when a stored entry is not a number', async () => {
    storage.values.set('otp.autoSend.claims.v1', JSON.stringify({ entries: { a: 'soon' } }));
    await expect(
      ledger.claim({
        connectionId: 'pair-1',
        requestId: 'req-1',
        code: CODE,
        expiresAt: NOW + MINUTE,
      }),
    ).resolves.toBe(false);
  });

  it('fails closed when the stored entries are an array', async () => {
    storage.values.set('otp.autoSend.claims.v1', JSON.stringify({ entries: [1, 2] }));
    await expect(
      ledger.claim({
        connectionId: 'pair-1',
        requestId: 'req-1',
        code: CODE,
        expiresAt: NOW + MINUTE,
      }),
    ).resolves.toBe(false);
  });

  it('fails closed when the claim cannot be written', async () => {
    const broken = createSendLedger(
      {
        read: () => Promise.resolve(null),
        write: () => Promise.reject(new Error('keystore locked')),
      },
      () => now,
    );
    await expect(
      broken.claim({
        connectionId: 'pair-1',
        requestId: 'req-1',
        code: CODE,
        expiresAt: NOW + MINUTE,
      }),
    ).resolves.toBe(false);
  });

  it('fails closed when the store cannot be read', async () => {
    const broken = createSendLedger(
      {
        read: () => Promise.reject(new Error('locked')),
        write: () => Promise.resolve(),
      },
      () => now,
    );
    await expect(
      broken.claim({
        connectionId: 'pair-1',
        requestId: 'req-1',
        code: CODE,
        expiresAt: NOW + MINUTE,
      }),
    ).resolves.toBe(false);
    await expect(broken.isSpent({ connectionId: 'pair-1', code: CODE })).resolves.toBe(true);
  });
});
