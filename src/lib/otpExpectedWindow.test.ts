import {
  isExpectationLive,
  MAX_EXPECTATION_MS,
  openExpectation,
  pickExpectation,
} from './otpExpectedWindow';

/**
 * The expectation window is the containment rule for SMS auto-read: with
 * `RECEIVE_SMS` granted the receiver is handed every message, and this is what
 * decides that almost all of them are never acted on.
 *
 * A message is only ever handed to JavaScript, and so only ever submitted,
 * while a bank request the user themselves triggered is outstanding. Outside
 * that window a message carrying a code may still be put into the bounded
 * native stash, where nothing happens to it until a request appears.
 */

const NOW = 1_700_000_000_000;

/**
 * Builds a pending request with a deadline relative to {@link NOW}.
 *
 * @param id - Request id.
 * @param deadlineOffsetMs - Milliseconds after `NOW` the request expires.
 * @returns A pending request shaped like the importer's contract.
 */
function request(id: string, deadlineOffsetMs: number) {
  return { id, bankId: 'onezero', createdAt: NOW, deadline: NOW + deadlineOffsetMs };
}

describe('openExpectation', () => {
  it('rides on the request deadline when that is sooner than the cap', () => {
    const expectation = openExpectation(request('a', 60_000), NOW);

    expect(expectation).toEqual({ requestId: 'a', expiresAt: NOW + 60_000 });
  });

  it('caps a far-future deadline so a bad value cannot hold the window open', () => {
    const expectation = openExpectation(request('a', 48 * 60 * 60 * 1000), NOW);

    expect(expectation.expiresAt).toBe(NOW + MAX_EXPECTATION_MS);
  });

  it('counts the cap from when the request was raised, not from this read', () => {
    const raised = { ...request('a', 48 * 60 * 60 * 1000), createdAt: NOW - 11 * 60_000 };

    expect(openExpectation(raised, NOW).expiresAt).toBe(NOW - 60_000);
  });

  it('returns a dead window for a request raised in the future', () => {
    const future = { ...request('a', 60_000), createdAt: NOW + 1 };

    expect(Number.isNaN(openExpectation(future, NOW).expiresAt)).toBe(true);
  });
});

describe('isExpectationLive', () => {
  it('is shut when nothing is expected', () => {
    expect(isExpectationLive(null, NOW)).toBe(false);
  });

  it('is open before the expiry', () => {
    expect(isExpectationLive({ requestId: 'a', expiresAt: NOW + 1 }, NOW)).toBe(true);
  });

  it('is shut at the expiry, not merely after it', () => {
    expect(isExpectationLive({ requestId: 'a', expiresAt: NOW }, NOW)).toBe(false);
  });

  it('is shut once the expiry has passed', () => {
    expect(isExpectationLive({ requestId: 'a', expiresAt: NOW - 1 }, NOW)).toBe(false);
  });
});

describe('pickExpectation', () => {
  it('returns nothing when no requests are pending', () => {
    expect(pickExpectation([], NOW)).toBeNull();
  });

  it('ignores requests whose deadline has already passed', () => {
    expect(pickExpectation([request('old', -1)], NOW)).toBeNull();
  });

  it('ignores a request whose deadline is not a number', () => {
    expect(pickExpectation([request('broken', Number.NaN)], NOW)).toBeNull();
  });

  it('ignores a request raised more than ten minutes ago, even with a long deadline', () => {
    const stale = { ...request('stale', 60 * 60_000), createdAt: NOW - 11 * 60_000 };

    expect(pickExpectation([stale], NOW)).toBeNull();
  });

  it('ignores a request with no usable opening time', () => {
    const broken = { ...request('broken', 60_000), createdAt: Number.NaN };

    expect(pickExpectation([broken], NOW)).toBeNull();
  });

  it('ignores a request the importer says was raised in the future', () => {
    // A clock skew must not let the window outlive the ten-minute claim.
    const future = { ...request('future', 48 * 60 * 60_000), createdAt: NOW + 5 * 60_000 };

    expect(pickExpectation([future], NOW)).toBeNull();
  });

  it('closes exactly at createdAt + the cap', () => {
    const atCap = { ...request('a', 48 * 60 * 60_000), createdAt: NOW - MAX_EXPECTATION_MS };

    expect(pickExpectation([atCap], NOW)).toBeNull();
  });

  it('picks the request that expires first, since that is the urgent one', () => {
    const picked = pickExpectation([request('later', 120_000), request('sooner', 30_000)], NOW);

    expect(picked?.requestId).toBe('sooner');
  });
});
