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
        code: CODE,
        expiresAt: now + MINUTE,
      }),
    ).resolves.toBe(true);
  });

  it('holds a reservation until one millisecond before its cap', async () => {
    await expect(
      ledger.claim({
        connectionId: 'pair-1',
        requestId: 'req-1',
        code: CODE,
        expiresAt: NOW + 10 * MINUTE,
      }),
    ).resolves.toBe(true);
    now += 10 * MINUTE - 1;
    await expect(
      ledger.claim({
        connectionId: 'pair-1',
        requestId: 'req-1',
        code: CODE,
        expiresAt: NOW + 10 * MINUTE,
      }),
    ).resolves.toBe(false);
    now += 1;
    // The stored cap is pruned at the instant it is reached, so a new window
    // starts clear.
    await expect(
      ledger.claim({
        connectionId: 'pair-1',
        requestId: 'req-1',
        code: CODE,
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
        code: CODE,
        expiresAt: NOW + 15 * MINUTE,
      }),
    ).resolves.toBe(false);
  });

  it('bounds a reservation even when the importer deadline is far away', async () => {
    const far = 24 * 60 * MINUTE;
    await expect(
      ledger.claim({
        connectionId: 'pair-1',
        requestId: 'req-1',
        code: CODE,
        expiresAt: NOW + far,
      }),
    ).resolves.toBe(true);
    now += 11 * MINUTE;
    await expect(
      ledger.claim({
        connectionId: 'pair-1',
        requestId: 'req-1',
        code: CODE,
        expiresAt: NOW + far,
      }),
    ).resolves.toBe(true);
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
    await expect(
      ledger.claim({
        connectionId: 'pair-1',
        requestId: 'req-1',
        code: CODE,
        expiresAt: NOW + MINUTE,
      }),
    ).resolves.toBe(false);
  });

  it('fails closed when the code reservations are corrupt', async () => {
    storage.values.set(
      'otp.autoSend.claims.v1',
      JSON.stringify({ entries: {}, codes: { a: 'soon' } }),
    );
    await expect(
      ledger.claim({
        connectionId: 'pair-1',
        requestId: 'req-1',
        code: CODE,
        expiresAt: NOW + MINUTE,
      }),
    ).resolves.toBe(false);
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

  it('fails closed when the spent file is corrupt', async () => {
    storage.values.set('otp.spentCodes.v1', '[]');
    await expect(ledger.isSpent({ connectionId: 'pair-1', code: CODE })).resolves.toBe(true);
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
