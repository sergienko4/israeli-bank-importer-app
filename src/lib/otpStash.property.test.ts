/**
 * Property-based tests for the held-message stash.
 *
 * The examples beside this file cover the orderings we thought of. These cover
 * the ones we did not. The stash is filled from messages an attacker can send
 * at will, so the selector must be total, and anything it hands back must
 * satisfy every rule that makes an unattended submission safe.
 */
import * as fc from 'fast-check';

import { extractOtpCode } from './otpMessage';
import {
  liveStashEntries,
  selectStashedCode,
  STASH_SPENT,
  STASH_TTL_MS,
  type StashedCode,
  stashedCopiesOf,
  type StashedMessage,
} from './otpStash';

const NOW = 1_785_265_164_486;
const REQUEST_ID = 'req-1';
const PAIRING = 'pair-1';
/** Few enough that two pairings regularly hold the same code. */
const CODES = ['481920', '735102'] as const;

// Every pairing a held message can name: this one, another, none recorded by
// an older build, and the key missing altogether.
const messageArb: fc.Arbitrary<StashedMessage> = fc.record(
  {
    id: fc.string({ minLength: 1 }),
    body: fc.oneof(
      fc.string(),
      fc.stringMatching(/^[ A-Za-z]{0,20}\d{4,8}[ A-Za-z]{0,20}$/),
      fc.constantFrom(...CODES).map((code) => `Your code is ${code}`),
    ),
    sender: fc.string(),
    receivedAt: fc.integer({ min: NOW - 2 * STASH_TTL_MS, max: NOW }),
    attempted: fc.array(fc.constantFrom(REQUEST_ID, 'req-other', STASH_SPENT), { maxLength: 3 }),
    connectionId: fc.constantFrom(PAIRING, 'pair-2', ''),
  },
  { requiredKeys: ['id', 'body', 'sender', 'receivedAt', 'attempted'] },
);

const stashArb = fc.array(messageArb, { maxLength: 6 });

/** The question every selection below answers. */
const QUERY = { requestId: REQUEST_ID, now: NOW, connectionId: PAIRING };

/**
 * Runs for a property that must see real choices. The generator chooses in
 * about one stash in ten, and acknowledges a copy in about one in sixteen, so
 * at fast-check's default of 100 runs a test would now and then see none.
 */
const CHOOSING_RUNS = 1_000;

/**
 * The messages held for {@link PAIRING} alone.
 * @param entries - Everything held.
 * @returns Only the ones captured under that pairing.
 */
function heldForPairing(entries: readonly StashedMessage[]): StashedMessage[] {
  return entries.filter((entry) => entry.connectionId === PAIRING);
}

/**
 * Checks every message the selector chooses for {@link PAIRING}.
 *
 * Fails when no run chose anything: a check that only ever saw null would
 * pass without having tested a single choice.
 *
 * @param check - What must hold of a choice and the stash it came from.
 */
function forEveryChoice(
  check: (found: StashedCode, entries: readonly StashedMessage[]) => void,
): void {
  let chosen = 0;
  fc.assert(
    fc.property(stashArb, (entries) => {
      const found = selectStashedCode(entries, QUERY);
      if (found === null) return;
      chosen += 1;
      check(found, entries);
    }),
    { numRuns: CHOOSING_RUNS },
  );
  expect(chosen).toBeGreaterThan(0);
}

describe('selectStashedCode properties', () => {
  it('is total: no stash makes it throw', () => {
    fc.assert(
      fc.property(stashArb, (entries) => {
        expect(() => selectStashedCode(entries, QUERY)).not.toThrow();
      }),
    );
  });

  it('only ever returns a message that was in the stash', () => {
    forEveryChoice((found, entries) => {
      expect(entries).toContain(found.entry);
    });
  });

  it('returns exactly the code its own message parses to', () => {
    forEveryChoice((found) => {
      expect(extractOtpCode(found.entry.body)).toBe(found.code);
    });
  });

  it('never returns a message already attempted against this request', () => {
    forEveryChoice((found) => {
      expect(found.entry.attempted).not.toContain(REQUEST_ID);
    });
  });

  // The one marker that outlives the request it was written for: a code the
  // importer accepted is spent for everybody, whichever request is asking.
  it('never returns a message whose code has already been spent', () => {
    forEveryChoice((found) => {
      expect(found.entry.attempted).not.toContain(STASH_SPENT);
    });
  });

  it('never returns a message that has aged out', () => {
    forEveryChoice((found) => {
      expect(NOW - found.entry.receivedAt).toBeLessThan(STASH_TTL_MS);
    });
  });

  it('never invents a code the stash does not literally contain', () => {
    forEveryChoice((found) => {
      expect(found.entry.body).toContain(found.code);
    });
  });
});

describe('selectStashedCode pairing properties', () => {
  it('never returns a message captured under another pairing', () => {
    forEveryChoice((found) => {
      expect(found.entry.connectionId).toBe(PAIRING);
    });
  });

  // Another pairing's messages can neither supply the code nor make this
  // pairing's own code look ambiguous. Compared on every stash, not only the
  // ones that chose, since a code made to look ambiguous comes back as null.
  it('chooses exactly as it would with only this pairing held', () => {
    let chosen = 0;
    fc.assert(
      fc.property(stashArb, (entries) => {
        const alone = selectStashedCode(heldForPairing(entries), QUERY);
        if (alone !== null) chosen += 1;
        expect(selectStashedCode(entries, QUERY)).toEqual(alone);
      }),
      { numRuns: CHOOSING_RUNS },
    );
    expect(chosen).toBeGreaterThan(0);
  });

  it('chooses nothing for a pairing that has no id', () => {
    fc.assert(
      fc.property(stashArb, (entries) => {
        expect(selectStashedCode(entries, { ...QUERY, connectionId: '' })).toBeNull();
      }),
    );
  });
});

describe('stashedCopiesOf properties', () => {
  it('acknowledges exactly the live copies held for this pairing', () => {
    let acknowledged = 0;
    fc.assert(
      fc.property(stashArb, fc.constantFrom(...CODES), (entries, code) => {
        const query = { code, now: NOW, connectionId: PAIRING };
        const copies = stashedCopiesOf(entries, query);
        if (copies.length > 0) acknowledged += 1;
        expect(copies.every((entry) => entry.connectionId === PAIRING)).toBe(true);
        expect(copies).toEqual(stashedCopiesOf(heldForPairing(entries), query));
      }),
      { numRuns: CHOOSING_RUNS },
    );
    expect(acknowledged).toBeGreaterThan(0);
  });

  it('acknowledges nothing for a pairing that has no id', () => {
    let tempting = 0;
    fc.assert(
      fc.property(stashArb, fc.constantFrom(...CODES), (entries, code) => {
        const unowned = liveStashEntries(entries, NOW).filter(
          (entry) => entry.connectionId === '' && extractOtpCode(entry.body) === code,
        );
        if (unowned.length > 0) tempting += 1;
        expect(stashedCopiesOf(entries, { code, now: NOW, connectionId: '' })).toEqual([]);
      }),
      { numRuns: CHOOSING_RUNS },
    );
    // Some run must have held a copy that names no pairing either.
    expect(tempting).toBeGreaterThan(0);
  });
});

describe('liveStashEntries properties', () => {
  it('only ever removes entries', () => {
    fc.assert(
      fc.property(stashArb, (entries) => {
        const live = liveStashEntries(entries, NOW);
        expect(live.length).toBeLessThanOrEqual(entries.length);
        expect(live.every((entry) => entries.includes(entry))).toBe(true);
      }),
    );
  });

  it('is idempotent: filtering twice changes nothing', () => {
    fc.assert(
      fc.property(stashArb, (entries) => {
        const once = liveStashEntries(entries, NOW);
        expect(liveStashEntries(once, NOW)).toEqual(once);
      }),
    );
  });
});
