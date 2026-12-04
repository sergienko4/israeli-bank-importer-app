import type { BackgroundSubmitPorts } from './otpBackgroundSubmit';
import { autoSubmitFromMessage, ledgerClaim, SendClaimedError } from './otpBackgroundSubmit';
import { SendRefusedError } from './otpCaptureSwitch';
import { ACK_MARGIN_MS, MIN_SEND_MS, TASK_BUDGET_MS } from './otpDeadline';

/**
 * The background submit path. This runs with no UI attached and possibly with
 * the app killed, so every stopping condition has to be explicit — there is no
 * user watching to notice it did the wrong thing.
 *
 * The ordering matters and is asserted here: extraction happens before any
 * network call, so an ordinary message costs nothing and reaches nothing.
 */

const NOW = 1_700_000_000_000;
const SESSION = {
  baseUrl: 'https://importer.local',
  token: 't',
  pairing: 0,
  connectionId: 'pair-1',
};

/** A pending request, live at {@link NOW}. */
const LIVE = { id: 'req-1', bankId: 'onezero', createdAt: NOW, deadline: NOW + 60_000 };

/**
 * Builds ports each test overrides as needed, recording what was submitted.
 *
 * @param overrides - Ports to replace.
 * @returns The ports plus the recorded submissions.
 */
function ports(overrides: Partial<BackgroundSubmitPorts> = {}) {
  const submitted: { id: string; code: string }[] = [];
  const base: BackgroundSubmitPorts = {
    loadSession: () => Promise.resolve(SESSION),
    getPending: () => Promise.resolve([LIVE]),
    capturedConnectionId: 'pair-1',
    // The gate's order: the window before the persisted claim, and both the
    // window and the caller's claim again in the step that sends.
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
    markSpent: () => Promise.resolve(),
    now: () => NOW,
    remainingMs: () => TASK_BUDGET_MS,
    ...overrides,
  };
  return { ports: base, submitted };
}

describe('the claim on a send start', () => {
  it.each([
    { left: TASK_BUDGET_MS, outcome: 'submitted', sends: 1 },
    { left: MIN_SEND_MS, outcome: 'submitted', sends: 1 },
    { left: MIN_SEND_MS - 1, outcome: 'not-allowed', sends: 0 },
    { left: 0, outcome: 'not-allowed', sends: 0 },
  ])('with $left ms left, ends $outcome', async ({ left, outcome, sends }) => {
    // Once the task returns nothing keeps the process running, so a send with
    // too little time to finish inside the task must not start at all.
    const { ports: p, submitted } = ports({ remainingMs: () => left });

    await expect(autoSubmitFromMessage('Your code is 481920', p)).resolves.toBe(outcome);
    expect(submitted).toHaveLength(sends);
  });

  it('reads the time left as the send starts, not as the message arrives', async () => {
    let left = TASK_BUDGET_MS;
    const { ports: p, submitted } = ports({
      remainingMs: () => left,
      getPending: () => {
        left = MIN_SEND_MS - 1;
        return Promise.resolve([LIVE]);
      },
    });

    await expect(autoSubmitFromMessage('Your code is 481920', p)).resolves.toBe('not-allowed');
    expect(submitted).toEqual([]);
  });
});

describe('autoSubmitFromMessage', () => {
  it('refuses a body captured under another pairing, asking its importer nothing', async () => {
    const getPending = jest.fn(() => Promise.resolve([LIVE]));
    const markSpent = jest.fn(() => Promise.resolve());
    const { ports: p, submitted } = ports({
      capturedConnectionId: 'pair-2',
      getPending,
      markSpent,
    });

    await expect(autoSubmitFromMessage('Your code is 481920', p)).resolves.toBe('not-allowed');
    expect(getPending).not.toHaveBeenCalled();
    expect(markSpent).not.toHaveBeenCalled();
    expect(submitted).toEqual([]);
  });

  it('refuses a body with no captured pairing without loading a session', async () => {
    // Loading one may renew a token or mint an id, all for a body no pairing owns.
    const loadSession = jest.fn(() => Promise.resolve(SESSION));
    const markSpent = jest.fn(() => Promise.resolve());
    const { ports: p, submitted } = ports({ capturedConnectionId: '', loadSession, markSpent });

    await expect(autoSubmitFromMessage('Your code is 481920', p)).resolves.toBe('not-allowed');
    expect(loadSession).not.toHaveBeenCalled();
    expect(markSpent).not.toHaveBeenCalled();
    expect(submitted).toEqual([]);
  });

  it('refuses a body captured under a pairing stored before ids, asking the importer nothing', async () => {
    // Such a session cannot name its pairing, so no capture can prove it belongs.
    const getPending = jest.fn(() => Promise.resolve([LIVE]));
    const { ports: p, submitted } = ports({
      loadSession: () => Promise.resolve({ ...SESSION, connectionId: undefined }),
      getPending,
    });

    await expect(autoSubmitFromMessage('Your code is 481920', p)).resolves.toBe('not-allowed');
    expect(getPending).not.toHaveBeenCalled();
    expect(submitted).toEqual([]);
  });

  it('refuses a body captured under a session whose id is empty', async () => {
    const getPending = jest.fn(() => Promise.resolve([LIVE]));
    const { ports: p, submitted } = ports({
      loadSession: () => Promise.resolve({ ...SESSION, connectionId: '' }),
      getPending,
    });

    await expect(autoSubmitFromMessage('Your code is 481920', p)).resolves.toBe('not-allowed');
    expect(getPending).not.toHaveBeenCalled();
    expect(submitted).toEqual([]);
  });

  it('submits the code against the pending request', async () => {
    const { ports: p, submitted } = ports();

    await expect(autoSubmitFromMessage('Your code is 481920', p)).resolves.toBe('submitted');
    expect(submitted).toEqual([{ id: 'req-1', code: '481920' }]);
  });

  it('stops without a verdict when capture was switched off before the send', async () => {
    // The code never left the device: neither a refusal by the importer nor a
    // send whose fate is unknown, and nothing worth trying again.
    const markSpent = jest.fn().mockResolvedValue(undefined);
    const { ports: p } = ports({
      markSpent,
      submit: () => Promise.reject(new SendRefusedError()),
    });

    await expect(autoSubmitFromMessage('Your code is 481920', p)).resolves.toBe('not-allowed');
    expect(markSpent).not.toHaveBeenCalled();
  });

  it('sends nothing, and claims nothing, once the request window has closed', async () => {
    // The deadline can pass between finding the request and reaching the send:
    // the first reading picks the request, every later one is past its end.
    const readings = [NOW];
    const claim = jest.fn().mockResolvedValue(true);
    const { ports: p, submitted } = ports({
      claim,
      now: () => readings.shift() ?? LIVE.deadline,
    });

    await expect(autoSubmitFromMessage('Your code is 481920', p)).resolves.toBe('not-allowed');
    expect(claim).not.toHaveBeenCalled();
    expect(submitted).toEqual([]);
  });

  it('reaches nothing over the network for a message with no code', async () => {
    let reached = false;
    const { ports: p } = ports({
      loadSession: () => {
        reached = true;
        return Promise.resolve(SESSION);
      },
    });

    await expect(autoSubmitFromMessage('Mum says call me back', p)).resolves.toBe('no-code');
    expect(reached).toBe(false);
  });

  it('refuses a message carrying two different digit runs', async () => {
    const { ports: p, submitted } = ports();

    await expect(autoSubmitFromMessage('Card 4580 code 481920', p)).resolves.toBe('no-code');
    expect(submitted).toEqual([]);
  });

  it('does nothing when no request is pending', async () => {
    const { ports: p, submitted } = ports({ getPending: () => Promise.resolve([]) });

    await expect(autoSubmitFromMessage('Your code is 481920', p)).resolves.toBe('no-pending');
    expect(submitted).toEqual([]);
  });

  it('does nothing when every pending request has already expired', async () => {
    const { ports: p, submitted } = ports({
      getPending: () => Promise.resolve([{ ...LIVE, deadline: NOW - 1 }]),
    });

    await expect(autoSubmitFromMessage('Your code is 481920', p)).resolves.toBe('no-pending');
    expect(submitted).toEqual([]);
  });

  it('does nothing when the device is not connected to an importer', async () => {
    const { ports: p, submitted } = ports({ loadSession: () => Promise.resolve(null) });

    await expect(autoSubmitFromMessage('Your code is 481920', p)).resolves.toBe('no-session');
    expect(submitted).toEqual([]);
  });

  it('reports a rejected code rather than retrying it', async () => {
    const { ports: p } = ports({
      submit: () => Promise.resolve({ ok: false, error: 'wrong code' }),
    });

    await expect(autoSubmitFromMessage('Your code is 481920', p)).resolves.toBe('rejected');
  });

  it('survives an importer that is unreachable', async () => {
    const { ports: p } = ports({ getPending: () => Promise.reject(new Error('offline')) });

    await expect(autoSubmitFromMessage('Your code is 481920', p)).resolves.toBe('failed');
  });

  it('will not call a lost send a failure, because the code may have landed', async () => {
    // The request was already on its way when the connection went — a phone
    // leaving the house mid-send is the ordinary case here. The importer may
    // have taken the code and passed it to the bank, with only the answer lost.
    // Reporting that as a failure invites a caller to send it again, and a bank
    // grants only a handful of attempts before it locks the request out.
    const submit = jest.fn(() => Promise.reject(new Error('connection reset')));
    const markSpent = jest.fn().mockResolvedValue(undefined);
    const { ports: p } = ports({ submit, markSpent });

    await expect(autoSubmitFromMessage('Your code is 481920', p)).resolves.toBe('unknown');
    expect(submit).toHaveBeenCalledTimes(1);
    expect(markSpent).toHaveBeenCalledWith({ connectionId: 'pair-1', code: '481920' });
  });

  it.each([503, 408, 429])(
    'reports a %i as a code in doubt rather than a refusal, and spends it',
    async (status) => {
      // The importer did not judge the code, so it must not be reported as a
      // refusal. The request did reach the importer, though, and a proxy error
      // says nothing about whether the code was forwarded first. The code is
      // spent, so the outcome must be one the retry loop stops on.
      const markSpent = jest.fn().mockResolvedValue(undefined);
      const { ports: p } = ports({
        markSpent,
        submit: () => Promise.resolve({ ok: false, error: 'bad gateway', status }),
      });

      await expect(autoSubmitFromMessage('Your code is 481920', p)).resolves.toBe('unknown');
      expect(markSpent).toHaveBeenCalledWith({ connectionId: 'pair-1', code: '481920' });
    },
  );

  it('reports what the importer said even when the spent record cannot be written', async () => {
    const markSpent = jest.fn().mockRejectedValue(new Error('disk full'));
    const { ports: p } = ports({ markSpent });

    await expect(autoSubmitFromMessage('Your code is 481920', p)).resolves.toBe('submitted');
    expect(markSpent).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['submitted', () => Promise.resolve({ ok: true })],
    ['unknown', () => Promise.reject(new Error('connection reset'))],
  ] as const)(
    'reports %s within the run when the spent record never answers',
    async (outcome, answer) => {
      // The held-message drain runs after this in the same task, so a store that
      // never answers must not keep the outcome from it.
      let left = TASK_BUDGET_MS;
      const { ports: p } = ports({
        remainingMs: () => left,
        submit: async ({ reserve }) => {
          await reserve();
          left = ACK_MARGIN_MS + 20;
          return answer();
        },
        markSpent: () => new Promise<void>(() => undefined),
      });

      await expect(autoSubmitFromMessage('Your code is 481920', p)).resolves.toBe(outcome);
    },
  );

  it('still starts the spent record when no room is left to wait for it', async () => {
    // Only the wait is given up: the write still goes out, so a later run in
    // this process finds the code spent once it lands.
    let left = TASK_BUDGET_MS;
    const markSpent = jest.fn(() => new Promise<void>(() => undefined));
    const { ports: p } = ports({
      remainingMs: () => left,
      submit: async ({ reserve }) => {
        await reserve();
        left = ACK_MARGIN_MS;
        return { ok: true };
      },
      markSpent,
    });

    await expect(autoSubmitFromMessage('Your code is 481920', p)).resolves.toBe('submitted');
    expect(markSpent).toHaveBeenCalledWith({ connectionId: 'pair-1', code: '481920' });
  });

  it('reports what the importer said even when the spent record throws outright', async () => {
    const { ports: p } = ports({
      markSpent: () => {
        throw new Error('Keystore unavailable.');
      },
    });

    await expect(autoSubmitFromMessage('Your code is 481920', p)).resolves.toBe('submitted');
  });

  it('tells a lost send apart from never having sent at all', async () => {
    // Both are "we could not finish", but only one leaves the code unspent, and
    // that difference is the whole reason a caller may retry one and not the
    // other.
    const lost = ports({ submit: () => Promise.reject(new Error('connection reset')) });
    const never = ports({ loadSession: () => Promise.reject(new Error('keystore locked')) });

    const [a, b] = await Promise.all([
      autoSubmitFromMessage('Your code is 481920', lost.ports),
      autoSubmitFromMessage('Your code is 481920', never.ports),
    ]);
    expect(a).toBe('unknown');
    expect(b).toBe('failed');
  });
});

describe('the persisted one-shot ledger', () => {
  it('refuses a request already claimed by another process', async () => {
    const claim = jest.fn().mockResolvedValue(false);
    const markSpent = jest.fn().mockResolvedValue(undefined);
    const { ports: p, submitted } = ports({ claim, markSpent });

    await expect(autoSubmitFromMessage('Your code is 481920', p)).resolves.toBe('not-allowed');
    expect(claim).toHaveBeenCalledWith({
      connectionId: 'pair-1',
      requestId: 'req-1',
      code: '481920',
      expiresAt: LIVE.deadline,
    });
    expect(markSpent).not.toHaveBeenCalled();
    expect(submitted).toEqual([]);
  });

  it('does not release a claim another process already holds', async () => {
    const release = jest.fn().mockResolvedValue(undefined);
    const { ports: p, submitted } = ports({
      claim: jest.fn().mockResolvedValue(false),
      release,
    });

    await expect(autoSubmitFromMessage('Your code is 481920', p)).resolves.toBe('not-allowed');
    expect(release).not.toHaveBeenCalled();
    expect(submitted).toEqual([]);
  });

  it('marks an accepted code spent for later requests', async () => {
    const markSpent = jest.fn().mockResolvedValue(undefined);
    const { ports: p } = ports({ claim: jest.fn().mockResolvedValue(true), markSpent });

    await expect(autoSubmitFromMessage('Your code is 481920', p)).resolves.toBe('submitted');
    expect(markSpent).toHaveBeenCalledWith({ connectionId: 'pair-1', code: '481920' });
  });
});

describe('ledgerClaim', () => {
  const INPUT = {
    connectionId: 'pair-1',
    requestId: 'req-1',
    code: '481920',
    expiresAt: LIVE.deadline,
  };

  /**
   * Builds a fully wired set of ledger ports.
   *
   * @param overrides - Ports to replace.
   * @returns The ports.
   */
  function ledger(overrides: Partial<BackgroundSubmitPorts> = {}) {
    return {
      claim: jest.fn().mockResolvedValue(true),
      isSpent: jest.fn().mockResolvedValue(false),
      markSpent: jest.fn().mockResolvedValue(undefined),
      release: jest.fn().mockResolvedValue(undefined),
      ...overrides,
    };
  }

  it.each([
    { field: 'connectionId', input: { ...INPUT, connectionId: '' } },
    { field: 'requestId', input: { ...INPUT, requestId: '' } },
    { field: 'code', input: { ...INPUT, code: '' } },
  ])('refuses to reserve with an empty $field', async ({ input }) => {
    const ports = ledger();

    await expect(ledgerClaim(ports, input).reserve()).resolves.toBe(false);
    expect(ports.isSpent).not.toHaveBeenCalled();
    expect(ports.claim).not.toHaveBeenCalled();
  });

  it('refuses to reserve a code already spent, without claiming', async () => {
    const ports = ledger({ isSpent: jest.fn().mockResolvedValue(true) });

    await expect(ledgerClaim(ports, INPUT).reserve()).resolves.toBe(false);
    expect(ports.claim).not.toHaveBeenCalled();
  });

  it('refuses to reserve when the spent record cannot be read', async () => {
    const ports = ledger({ isSpent: jest.fn().mockRejectedValue(new Error('locked')) });

    await expect(ledgerClaim(ports, INPUT).reserve()).resolves.toBe(false);
    expect(ports.claim).not.toHaveBeenCalled();
  });

  it('releases the claim it took once, and survives a release that fails', async () => {
    const ports = ledger({ release: jest.fn().mockRejectedValue(new Error('locked')) });
    const { reserve, releaseClaim } = ledgerClaim(ports, INPUT);

    await expect(reserve()).resolves.toBe(true);
    await expect(releaseClaim()).resolves.toBeUndefined();
    await expect(releaseClaim()).resolves.toBeUndefined();
    expect(ports.release).toHaveBeenCalledTimes(1);
    expect(ports.release).toHaveBeenCalledWith({
      connectionId: 'pair-1',
      requestId: 'req-1',
      code: '481920',
    });
  });

  it('refuses to reserve when a ledger port is missing', async () => {
    const claim = jest.fn().mockResolvedValue(true);
    const { reserve } = ledgerClaim(
      {
        claim,
        isSpent: () => Promise.resolve(false),
        markSpent: () => Promise.resolve(),
      },
      { connectionId: 'pair-1', requestId: 'req-1', code: '481920', expiresAt: NOW + 60_000 },
    );

    await expect(reserve()).resolves.toBe(false);
    expect(claim).not.toHaveBeenCalled();
  });

  it('does not release a claim it did not take', async () => {
    const release = jest.fn().mockResolvedValue(undefined);
    const { reserve, releaseClaim } = ledgerClaim(
      {
        claim: () => Promise.resolve(false),
        isSpent: () => Promise.resolve(false),
        markSpent: () => Promise.resolve(),
        release,
      },
      { connectionId: 'pair-1', requestId: 'req-1', code: '481920', expiresAt: NOW + 60_000 },
    );

    await expect(reserve()).resolves.toBe(false);
    await releaseClaim();
    expect(release).not.toHaveBeenCalled();
  });
});
