/**
 * Property: one automatic send per request, whatever the pairing or request id.
 *
 * The persisted claim is the only thing that makes this hold across a process
 * restart, so it must be true for every id pair, not just the fixtures.
 */
import { assert, asyncProperty, string } from 'fast-check';

import { createSendLedger, type SendLedgerStorage } from './otpSendLedger';

/**
 * A non-reversible stand-in for SHA-256.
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

/**
 * A storage map for one iteration.
 * @returns The storage and its backing map.
 */
function storage(): SendLedgerStorage & { readonly values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    read: (key) => Promise.resolve(values.get(key) ?? null),
    write: (key, value) => {
      values.set(key, value);
      return Promise.resolve();
    },
  };
}

describe('the automatic-send claim', () => {
  it('holds for every connection and request id', async () => {
    await assert(
      asyncProperty(
        string({ minLength: 1 }),
        string({ minLength: 1 }),
        async (connectionId, requestId) => {
          const ledger = createSendLedger(storage(), () => NOW);
          const first = await ledger.claim(connectionId, requestId, NOW + 60_000);
          const second = await ledger.claim(connectionId, requestId, NOW + 60_000);
          return first && !second;
        },
      ),
      { numRuns: 50 },
    );
  });
});
