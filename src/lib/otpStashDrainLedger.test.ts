import { changePairing, currentPairing } from '../auth/pairingGeneration';
import { SendClaimedError } from './otpBackgroundSubmit';
import { SendRefusedError } from './otpCaptureSwitch';
import { TASK_BUDGET_MS } from './otpDeadline';
import type { StashedMessage } from './otpStash';
import type { StashDrainPorts } from './otpStashDrain';
import { drainStash } from './otpStashDrain';

/**
 * The drain's side of the one-automatic-send rule.
 *
 * A held code is sent at most once, whichever process gets to it first. The
 * drain reserves the request and the code in the persisted ledger before it
 * queues, refuses a code already spent on another request, re-checks the
 * request window when the send starts, and after the send acknowledges only
 * copies that still belong to the pairing that sent.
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
    loadSession: () => Promise.resolve(SESSION),
    getPending: () => Promise.resolve([LIVE]),
    submit: ({ requestId, code, claim, stillOpen, reserve, releaseClaim }) =>
      reserve().then((reserved) => {
        if (!reserved) return Promise.reject(new SendClaimedError());
        if (!stillOpen() || !claim()) {
          return releaseClaim().then(() => Promise.reject(new SendRefusedError()));
        }
        submitted.push({ id: requestId, code });
        return Promise.resolve({ ok: true });
      }),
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
    // The code is reserved before the send queues behind a switch write, so the
    // importer's deadline can pass while it waits. Sending then would spend an
    // attempt on a code the importer has already given up on.
    let now = NOW;
    const {
      ports: p,
      submitted,
      consumed,
    } = ports({
      now: () => now,
      // The deadline passes after the request was selected, while the send is
      // still waiting for its turn.
      isSpent: () => {
        now = LIVE.deadline;
        return Promise.resolve(false);
      },
    });

    await expect(drainStash(p)).resolves.toBe('not-allowed');
    expect(submitted).toEqual([]);
    expect(consumed).toEqual([]);
  });

  it('acknowledges only its own snapshot when a sign-in lands during the re-list', async () => {
    // The post-send re-list belongs to the pairing that sent. A sign-in replaces
    // the stash, and a message captured for the replacement must not be consumed
    // because it happens to carry the same code.
    const session = { ...SESSION, pairing: currentPairing() };
    let reads = 0;
    const { ports: p, consumed } = ports({
      loadSession: () => Promise.resolve(session),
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
