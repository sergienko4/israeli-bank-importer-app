/**
 * End-to-end evidence that one request gets one automatic send.
 *
 * The unit tests use a fake claim, which cannot prove the real ledger and the
 * real gate compose the way the one-send rule requires. These run the persisted
 * ledger, the gate's lane, and both automatic paths together, so a regression
 * in any one of them shows up as a second POST.
 */
import { submitOtpUnattended } from '../api/importerClient';
import { currentPairing } from '../auth/pairingGeneration';
import { loadOtpAutoRead } from './otpAutoReadStore';
import { loadOtpAutoSubmit } from './otpAutoSubmitStore';
import { submitWhileAllowed } from './otpBackgroundGate';
import {
  autoSubmitFromMessage,
  type BackgroundSubmitPorts,
  type PairedSession,
} from './otpBackgroundSubmit';
import { loadOtpChannelIsApp } from './otpChannelStore';
import { TASK_BUDGET_MS } from './otpDeadline';
import { retryUntilAnswered } from './otpRetry';
import { createSendLedger, type SendLedger, type SendLedgerStorage } from './otpSendLedger';
import { type StashedMessage } from './otpStash';
import { drainStash, type StashDrainPorts } from './otpStashDrain';

jest.mock('./otpAutoReadPermission', () => ({
  checkReceiveSms: jest.fn().mockResolvedValue(true),
  isAutoReadBuild: () => true,
}));
jest.mock('../api/importerClient', () => ({ submitOtpUnattended: jest.fn() }));
jest.mock('./otpAutoReadStore', () => ({ loadOtpAutoRead: jest.fn() }));
jest.mock('./otpAutoSubmitStore', () => ({ loadOtpAutoSubmit: jest.fn() }));
jest.mock('./otpChannelStore', () => ({
  loadOtpChannelIsApp: jest.fn(),
  markOtpChannelStale: jest.fn(),
}));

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
const REQUEST = { id: 'req-1', bankId: 'onezero', createdAt: NOW, deadline: NOW + 300_000 };
const SESSION: PairedSession = {
  baseUrl: 'https://importer.local',
  token: 't',
  pairing: currentPairing(),
  connectionId: 'pair-1',
};

const mockedSubmit = jest.mocked(submitOtpUnattended);

/**
 * A storage map for one test.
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

/**
 * The real gate over one ledger.
 * @param ledger - The persisted claim and spent records.
 * @param overrides - Ports to replace.
 * @returns The ports the direct path and the drain share.
 */
function ports(
  ledger: SendLedger,
  overrides: Partial<BackgroundSubmitPorts> = {},
): BackgroundSubmitPorts {
  return {
    loadSession: () => Promise.resolve(SESSION),
    getPending: () => Promise.resolve([REQUEST]),
    submit: submitWhileAllowed,
    capturedConnectionId: SESSION.connectionId ?? '',
    claim: ledger.claim,
    release: ledger.release,
    isSpent: ledger.isSpent,
    markSpent: ledger.markSpent,
    now: () => NOW,
    remainingMs: () => TASK_BUDGET_MS,
    ...overrides,
  };
}

/**
 * A held message carrying a code.
 * @param code - The code in the body.
 * @returns The held message.
 */
function held(code: string): StashedMessage {
  return {
    id: 'msg-1',
    body: `Your code is ${code}`,
    sender: 'BANK',
    receivedAt: NOW - 1000,
    attempted: [],
    connectionId: 'pair-1',
  };
}

/**
 * The drain over one ledger and one held message.
 * @param ledger - The persisted claim and spent records.
 * @param message - The message to hold.
 * @returns The drain ports.
 */
function drainPorts(ledger: SendLedger, message: StashedMessage): StashDrainPorts {
  return {
    ...ports(ledger),
    spentAmong: ledger.spentAmong,
    list: () => Promise.resolve([message]),
    consume: () => Promise.resolve(),
    markAttempt: () => Promise.resolve(),
    stillOwned: () => true,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockedSubmit.mockResolvedValue({ ok: true });
  jest.mocked(loadOtpAutoRead).mockResolvedValue(true);
  jest.mocked(loadOtpAutoSubmit).mockResolvedValue(true);
  jest.mocked(loadOtpChannelIsApp).mockResolvedValue(true);
});

describe('one automatic send per request, over the real ledger', () => {
  it('sends once when three messages carry different codes', async () => {
    const ledger = createSendLedger(storage(), () => NOW);

    const outcomes = await Promise.all([
      autoSubmitFromMessage('Your code is 111111', ports(ledger)),
      autoSubmitFromMessage('Your code is 222222', ports(ledger)),
      autoSubmitFromMessage('Your code is 333333', ports(ledger)),
    ]);

    expect(mockedSubmit).toHaveBeenCalledTimes(1);
    expect(outcomes.filter((outcome) => outcome === 'submitted')).toHaveLength(1);
  });

  it('refuses a redelivery of the same message', async () => {
    const ledger = createSendLedger(storage(), () => NOW);
    const p = ports(ledger);

    await expect(autoSubmitFromMessage('Your code is 111111', p)).resolves.toBe('submitted');
    await expect(autoSubmitFromMessage('Your code is 111111', p)).resolves.toBe('not-allowed');
    expect(mockedSubmit).toHaveBeenCalledTimes(1);
  });

  it('refuses the request again after a process restart', async () => {
    const store = storage();
    const before = createSendLedger(store, () => NOW);
    await expect(autoSubmitFromMessage('Your code is 111111', ports(before))).resolves.toBe(
      'submitted',
    );

    // A different code proves the persisted claim, not the spent record, is
    // what refuses the second request after the process restarts.
    const restarted = createSendLedger(store, () => NOW);
    await expect(autoSubmitFromMessage('Your code is 222222', ports(restarted))).resolves.toBe(
      'not-allowed',
    );
    expect(mockedSubmit).toHaveBeenCalledTimes(1);
  });

  it('shares the claim between a direct body and the stash drain', async () => {
    const ledger = createSendLedger(storage(), () => NOW);
    await expect(autoSubmitFromMessage('Your code is 111111', ports(ledger))).resolves.toBe(
      'submitted',
    );

    await expect(drainStash(drainPorts(ledger, held('222222')))).resolves.toBe('ambiguous');
    expect(mockedSubmit).toHaveBeenCalledTimes(1);
  });

  it('lets a fresh code through when a crash left another code reserved', async () => {
    // A process that died after its POST and before markSpent leaves the old
    // code reserved but not spent, and its message still held. Offering it
    // again would make the fresh code look ambiguous until the old one expired.
    const store = storage();
    const died = createSendLedger(store, () => NOW);
    const old = { connectionId: 'pair-1', requestId: 'req-0', code: '111111' };
    await expect(died.claim({ ...old, expiresAt: NOW + 60_000 })).resolves.toBe(true);
    const ledger = createSendLedger(store, () => NOW);
    const messages = [{ ...held('111111'), id: 'msg-0' }, held('222222')];
    const p = { ...drainPorts(ledger, held('222222')), list: () => Promise.resolve(messages) };

    await expect(drainStash(p)).resolves.toBe('submitted');
    expect(mockedSubmit).toHaveBeenCalledTimes(1);
    expect(mockedSubmit).toHaveBeenCalledWith(expect.anything(), 'req-1', '222222');
  });

  it.each([
    ['this request', 'req-1'],
    ['another request', 'req-0'],
  ])('sends nothing while a running send for %s holds the other code', async (_label, id) => {
    // That send may give its code back unsent, leaving two equal candidates;
    // choosing the other code while it was held would then be a guess.
    const ledger = createSendLedger(storage(), () => NOW);
    const direct = { connectionId: 'pair-1', requestId: id, code: '111111' };
    await expect(ledger.claim({ ...direct, expiresAt: NOW + 60_000 })).resolves.toBe(true);
    const messages = [{ ...held('111111'), id: 'msg-0' }, held('222222')];
    const p = {
      ...drainPorts(ledger, held('222222')),
      list: () => Promise.resolve(messages),
      submit: async (send: Parameters<typeof submitWhileAllowed>[0]) => {
        await ledger.release(direct);
        return submitWhileAllowed(send);
      },
    };

    await expect(drainStash(p)).resolves.toBe('ambiguous');
    expect(mockedSubmit).not.toHaveBeenCalled();
  });

  it('makes one POST when a long importer deadline outlives the window', async () => {
    let clock = NOW;
    const long = { ...REQUEST, deadline: NOW + 48 * 60 * 60_000 };
    const ledger = createSendLedger(storage(), () => NOW);
    const p = ports(ledger, {
      getPending: () => Promise.resolve([long]),
      now: () => clock,
    });

    await expect(autoSubmitFromMessage('Your code is 111111', p)).resolves.toBe('submitted');
    clock = NOW + 11 * 60_000;
    await expect(autoSubmitFromMessage('Your code is 222222', p)).resolves.toBe('no-pending');
    expect(mockedSubmit).toHaveBeenCalledTimes(1);
  });

  it('holds the claim for the whole window and closes it exactly at the cap', async () => {
    // The ledger clock moves with the caller's, so a claim cap shorter than the
    // window would let a second code post just before the window closes.
    let clock = NOW;
    const long = { ...REQUEST, deadline: NOW + 48 * 60 * 60_000 };
    const ledger = createSendLedger(storage(), () => clock);
    const p = ports(ledger, {
      getPending: () => Promise.resolve([long]),
      now: () => clock,
    });

    await expect(autoSubmitFromMessage('Your code is 111111', p)).resolves.toBe('submitted');
    clock = NOW + 10 * 60_000 - 1;
    await expect(autoSubmitFromMessage('Your code is 222222', p)).resolves.toBe('not-allowed');
    clock = NOW + 10 * 60_000;
    await expect(autoSubmitFromMessage('Your code is 333333', p)).resolves.toBe('no-pending');

    clock = NOW + 11 * 60_000;
    const drain = {
      ...drainPorts(ledger, { ...held('444444'), receivedAt: NOW + 10 * 60_000 }),
      getPending: () => Promise.resolve([long]),
      now: () => clock,
    };
    await expect(drainStash(drain)).resolves.toBe('no-pending');
    expect(mockedSubmit).toHaveBeenCalledTimes(1);
  });

  it('does not send a held code for a request past its window', async () => {
    let clock = NOW;
    const long = { ...REQUEST, deadline: NOW + 48 * 60 * 60_000 };
    const ledger = createSendLedger(storage(), () => NOW);
    const p = {
      ...drainPorts(ledger, { ...held('222222'), receivedAt: NOW + 10 * 60_000 }),
      getPending: () => Promise.resolve([long]),
      now: () => clock,
    };

    clock = NOW + 11 * 60_000;
    await expect(drainStash(p)).resolves.toBe('no-pending');
    expect(mockedSubmit).not.toHaveBeenCalled();
  });

  it('refuses a request the importer says was raised in the future', async () => {
    const future = { ...REQUEST, createdAt: NOW + 5 * 60_000, deadline: NOW + 48 * 60 * 60_000 };
    const ledger = createSendLedger(storage(), () => NOW);

    await expect(
      autoSubmitFromMessage(
        'Your code is 111111',
        ports(ledger, { getPending: () => Promise.resolve([future]) }),
      ),
    ).resolves.toBe('no-pending');
    expect(mockedSubmit).not.toHaveBeenCalled();
  });

  it('stops after an unjudged answer without a second POST and leaves the code spent', async () => {
    const ledger = createSendLedger(storage(), () => NOW);
    mockedSubmit.mockResolvedValueOnce({ ok: false, error: 'gateway', status: 503 });

    const outcome = await retryUntilAnswered({
      attempt: () => autoSubmitFromMessage('Your code is 111111', ports(ledger)),
      wait: () => Promise.resolve(),
      now: () => NOW,
    });

    expect(outcome).toBe('unknown');
    expect(mockedSubmit).toHaveBeenCalledTimes(1);
    await expect(ledger.isSpent({ connectionId: 'pair-1', code: '111111' })).resolves.toBe(true);
  });

  it('releases the claim when the send is refused before it starts', async () => {
    const ledger = createSendLedger(storage(), () => NOW);
    const noTime = ports(ledger, { remainingMs: () => 0 });

    await expect(autoSubmitFromMessage('Your code is 111111', noTime)).resolves.toBe('not-allowed');
    await expect(autoSubmitFromMessage('Your code is 111111', ports(ledger))).resolves.toBe(
      'submitted',
    );
    expect(mockedSubmit).toHaveBeenCalledTimes(1);
  });
});
