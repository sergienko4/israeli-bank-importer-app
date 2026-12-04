import { changePairing, currentPairing } from '../auth/pairingGeneration';
import { SendClaimedError } from './otpBackgroundSubmit';
import { SendRefusedError } from './otpCaptureSwitch';
import { ACK_MARGIN_MS, TASK_BUDGET_MS } from './otpDeadline';
import type { StashedMessage } from './otpStash';
import type { StashDrainPorts } from './otpStashDrain';
import { drainStash } from './otpStashDrain';

/**
 * The drain's side of the one-automatic-send rule.
 *
 * A held code is sent at most once, whichever process gets to it first. The
 * drain refuses a code already spent on another request, reserves the request
 * and the code in the persisted ledger once the send's turn has come, re-checks
 * the request window when the send starts, and after the send marks the code
 * spent before acknowledging only copies that still belong to the pairing that
 * sent.
 */

const NOW = 1_700_000_000_000;
const SESSION = {
  baseUrl: 'https://importer.local',
  token: 't',
  pairing: 0,
  connectionId: 'pair-1',
};
const LIVE = { id: 'req-1', bankId: 'onezero', createdAt: NOW, deadline: NOW + 60_000 };

/**
 * Builds a held message, live at {@link NOW} unless overridden.
 *
 * @param over - Fields to replace.
 * @returns The message.
 */
function held(over: Partial<StashedMessage> = {}): StashedMessage {
  return {
    id: 'msg-1',
    body: 'Your code is 481920',
    sender: '+972500000000',
    receivedAt: NOW - 1000,
    attempted: [],
    connectionId: 'pair-1',
    ...over,
  };
}

/**
 * Builds ports each test overrides, recording every call that matters.
 *
 * @param overrides - Ports to replace.
 * @returns The ports plus the recorded calls.
 */
function ports(overrides: Partial<StashDrainPorts> = {}) {
  const submitted: { id: string; code: string }[] = [];
  const consumed: string[] = [];
  const attempts: { id: string; requestId: string }[] = [];
  const base: StashDrainPorts = {
    list: () => Promise.resolve([held()]),
    consume: (id) => {
      consumed.push(id);
      return Promise.resolve();
    },
    markAttempt: (id, requestId) => {
      attempts.push({ id, requestId });
      return Promise.resolve();
    },
    // Read when the drain runs, so a test that changed the pairing earlier in
    // the file does not leave every later session looking superseded.
    loadSession: () => Promise.resolve({ ...SESSION, pairing: currentPairing() }),
    getPending: () => Promise.resolve([LIVE]),
    // Mirrors the gate: the window is read before the claim is taken, and again
    // with the caller's own claim in the step that sends.
    submit: ({ requestId, code, claim, stillOpen, reserve, releaseClaim }) => {
      if (!stillOpen()) return Promise.reject(new SendRefusedError());
      return reserve().then((reserved) => {
        if (!reserved) return Promise.reject(new SendClaimedError());
        if (!stillOpen() || !claim()) {
          return releaseClaim().then(() => Promise.reject(new SendRefusedError()));
        }
        submitted.push({ id: requestId, code });
        return Promise.resolve({ ok: true });
      });
    },
    claim: () => Promise.resolve(true),
    release: () => Promise.resolve(),
    isSpent: () => Promise.resolve(false),
    spentAmong: () => Promise.resolve(new Set<string>()),
    markSpent: () => Promise.resolve(),
    now: () => NOW,
    stillOwned: () => true,
    remainingMs: () => TASK_BUDGET_MS,
    ...overrides,
  };
  return { ports: base, submitted, consumed, attempts };
}

describe('drainStash and the send ledger', () => {
  it('refuses a second automatic send for a request already claimed', async () => {
    const claim = jest.fn().mockResolvedValue(false);
    const { ports: p, submitted } = ports({ claim });

    await expect(drainStash(p)).resolves.toBe('ambiguous');
    expect(claim).toHaveBeenCalledWith({
      connectionId: 'pair-1',
      requestId: 'req-1',
      code: '481920',
      expiresAt: LIVE.deadline,
    });
    expect(submitted).toEqual([]);
  });

  it('makes no claim when the run no longer owns the drain', async () => {
    const claim = jest.fn().mockResolvedValue(true);
    const { ports: p, submitted } = ports({ stillOwned: () => false, claim });

    await expect(drainStash(p)).resolves.toBe('superseded');
    expect(claim).not.toHaveBeenCalled();
    expect(submitted).toEqual([]);
  });

  it('does not release a claim another send already holds', async () => {
    const release = jest.fn().mockResolvedValue(undefined);
    const { ports: p, submitted } = ports({
      claim: jest.fn().mockResolvedValue(false),
      release,
    });

    await expect(drainStash(p)).resolves.toBe('ambiguous');
    expect(release).not.toHaveBeenCalled();
    expect(submitted).toEqual([]);
  });

  it('ignores a spent copy when a different fresh code can answer', async () => {
    const spentAmong = jest.fn().mockResolvedValue(new Set(['481920']));
    const { ports: p, submitted } = ports({
      spentAmong,
      list: () =>
        Promise.resolve([
          held({ id: 'spent', body: 'Your code is 481920' }),
          held({ id: 'fresh', body: 'Your code is 654321' }),
        ]),
    });

    await expect(drainStash(p)).resolves.toBe('submitted');
    expect(submitted).toEqual([{ id: 'req-1', code: '654321' }]);
    expect(spentAmong).toHaveBeenCalledWith({
      connectionId: 'pair-1',
      codes: ['481920', '654321'],
    });
  });

  it.each([
    ['cannot be read', () => Promise.resolve(null)],
    ['read fails', () => Promise.reject(new Error('Keychain unavailable.'))],
  ])('offers nothing when the spent record %s', async (_label, spentAmong) => {
    // One held code, and a per-code check that would call it fresh: reading
    // the failure as "none spent", or falling back to that check, would send
    // it. Ruling out only what could be checked might also leave a different
    // code looking like the one answer, when that code is itself spent.
    const { ports: p, submitted } = ports({ spentAmong, isSpent: () => Promise.resolve(false) });

    await expect(drainStash(p)).resolves.toBe('ambiguous');
    expect(submitted).toEqual([]);
  });

  it('refuses a code already spent on a later request', async () => {
    const spentAmong = jest.fn().mockResolvedValue(new Set(['481920']));
    const { ports: p, submitted } = ports({ spentAmong });

    await expect(drainStash(p)).resolves.toBe('ambiguous');
    expect(spentAmong).toHaveBeenCalledWith({ connectionId: 'pair-1', codes: ['481920'] });
    expect(submitted).toEqual([]);
  });

  it('acknowledges the snapshot when the post-send re-list fails', async () => {
    let reads = 0;
    const { ports: p, consumed } = ports({
      list: () => {
        reads += 1;
        if (reads >= 3) return Promise.reject(new Error('native store gone'));
        return Promise.resolve([held()]);
      },
    });

    await expect(drainStash(p)).resolves.toBe('submitted');
    expect(consumed).toEqual(['msg-1']);
  });

  it('settles before the lease ends when the post-send re-list never answers', async () => {
    // The re-list has no deadline of its own. Unbounded, a store that never
    // answers would hold every copy unacknowledged past the lease, and the next
    // run would find the code still on offer.
    const events: string[] = [];
    let left = TASK_BUDGET_MS;
    let reads = 0;
    const { ports: p, consumed } = ports({
      remainingMs: () => left,
      list: () => {
        reads += 1;
        events.push('list');
        if (reads >= 3) return new Promise<StashedMessage[]>(() => undefined);
        return Promise.resolve([held()]);
      },
      submit: async ({ claim, reserve }) => {
        if (!(await reserve()) || !claim()) throw new SendRefusedError();
        // The send took most of the run: a sliver is left past the room kept
        // for the acknowledgements.
        left = ACK_MARGIN_MS + 20;
        return { ok: true };
      },
      markSpent: () => {
        events.push('spent');
        return Promise.resolve();
      },
    });

    await expect(drainStash(p)).resolves.toBe('submitted');
    expect(events).toEqual(['list', 'list', 'spent', 'list']);
    expect(consumed).toEqual(['msg-1']);
  });

  it('skips the re-list when only the room for the acknowledgements is left', async () => {
    let left = TASK_BUDGET_MS;
    let reads = 0;
    const { ports: p, consumed } = ports({
      remainingMs: () => left,
      list: () => {
        reads += 1;
        return Promise.resolve(reads >= 3 ? [held(), held({ id: 'twin' })] : [held()]);
      },
      submit: async ({ claim, reserve }) => {
        if (!(await reserve()) || !claim()) throw new SendRefusedError();
        left = ACK_MARGIN_MS;
        return { ok: true };
      },
    });

    await expect(drainStash(p)).resolves.toBe('submitted');
    expect(reads).toBe(2);
    expect(consumed).toEqual(['msg-1']);
  });

  it('acknowledges every copy when the spent record cannot be written', async () => {
    // The claim taken for the send still holds the request, so a storage failure
    // here must not leave the copies on offer or report the send as failed.
    const { ports: p, consumed } = ports({
      markSpent: () => Promise.reject(new Error('Keychain unavailable.')),
    });

    await expect(drainStash(p)).resolves.toBe('submitted');
    expect(consumed).toEqual(['msg-1']);
  });

  it('settles before the lease ends when the spent record never answers', async () => {
    // The record is best effort: the claim still holds the request. Unbounded, a
    // store that never answers would hold every copy unacknowledged past the
    // lease, and the next run would find the code still on offer.
    let left = TASK_BUDGET_MS;
    const { ports: p, consumed } = ports({
      remainingMs: () => left,
      submit: async ({ claim, reserve }) => {
        if (!(await reserve()) || !claim()) throw new SendRefusedError();
        left = ACK_MARGIN_MS + 20;
        return { ok: true };
      },
      markSpent: () => new Promise<void>(() => undefined),
    });

    await expect(drainStash(p)).resolves.toBe('submitted');
    expect(consumed).toEqual(['msg-1']);
  });

  it('records a rejected twin that arrived while the send was in flight', async () => {
    let reads = 0;
    const { ports: p, attempts } = ports({
      list: () => {
        reads += 1;
        return Promise.resolve(reads === 3 ? [held(), held({ id: 'twin' })] : [held()]);
      },
      submit: () => Promise.resolve({ ok: false, error: 'wrong code' }),
    });

    await expect(drainStash(p)).resolves.toBe('rejected');
    expect(attempts.map((attempt) => attempt.id)).toEqual(['msg-1', 'twin']);
  });

  it('acknowledges a twin that arrived while the send was in flight', async () => {
    let reads = 0;
    const { ports: p, consumed } = ports({
      list: () => {
        reads += 1;
        return Promise.resolve(reads === 3 ? [held(), held({ id: 'twin' })] : [held()]);
      },
    });

    await expect(drainStash(p)).resolves.toBe('submitted');
    expect(consumed).toEqual(['msg-1', 'twin']);
  });

  it('marks an accepted code spent for later requests', async () => {
    const markSpent = jest.fn().mockResolvedValue(undefined);
    const { ports: p } = ports({ markSpent });

    await expect(drainStash(p)).resolves.toBe('submitted');
    expect(markSpent).toHaveBeenCalledWith({ connectionId: 'pair-1', code: '481920' });
  });

  it('refuses a send whose request window closed while it waited its turn', async () => {
    // The importer's deadline can pass while the claim is being written.
    // Sending then would spend an attempt on a code the importer has already
    // given up on.
    let now = NOW;
    const {
      ports: p,
      submitted,
      consumed,
    } = ports({
      now: () => now,
      // The deadline passes after the request was selected, while the claim is
      // being taken.
      isSpent: () => {
        now = LIVE.deadline;
        return Promise.resolve(false);
      },
    });

    await expect(drainStash(p)).resolves.toBe('not-allowed');
    expect(submitted).toEqual([]);
    expect(consumed).toEqual([]);
  });

  it('skips the re-list when a sign-in lands while the send is in flight', async () => {
    let reads = 0;
    const { ports: p, consumed } = ports({
      list: () => {
        reads += 1;
        return Promise.resolve([held()]);
      },
      submit: async ({ claim, reserve }) => {
        if (!(await reserve()) || !claim()) throw new SendRefusedError();
        changePairing();
        return { ok: true };
      },
    });

    await expect(drainStash(p)).resolves.toBe('submitted');
    expect(reads).toBe(2);
    expect(consumed).toEqual(['msg-1']);
  });

  it('acknowledges only its own snapshot when a sign-in lands during the re-list', async () => {
    // The post-send re-list belongs to the pairing that sent. A sign-in replaces
    // the stash, and a message captured for the replacement must not be consumed
    // because it happens to carry the same code.
    let reads = 0;
    const { ports: p, consumed } = ports({
      list: () => {
        reads += 1;
        if (reads === 3) {
          changePairing();
          return Promise.resolve([held(), held({ id: 'new-pairing-twin' })]);
        }
        return Promise.resolve([held()]);
      },
    });

    await expect(drainStash(p)).resolves.toBe('submitted');
    expect(consumed).toEqual(['msg-1']);
  });
});
