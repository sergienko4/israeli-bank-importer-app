import { submitOtpUnattended } from '../api/importerClient';
import { withOtpLane } from '../api/writeQueue';
import { changePairing, currentPairing } from '../auth/pairingGeneration';
import { checkReceiveSms } from './otpAutoReadPermission';
import { loadOtpAutoRead, revokeOtpAutoRead } from './otpAutoReadStore';
import { loadOtpAutoSubmit } from './otpAutoSubmitStore';
import {
  backgroundCaptureAllowed,
  captureSendAllowed,
  checkCapturePermission,
  loadBackgroundCaptureAllowed,
  loadBackgroundCaptureHoldAllowed,
  submitWhileAllowed,
} from './otpBackgroundGate';
import type { CodeSend, PairedSession } from './otpBackgroundSubmit';
import { SendClaimedError } from './otpBackgroundSubmit';
import { SendRefusedError, writeSwitch } from './otpCaptureSwitch';
import { loadOtpChannelIsApp } from './otpChannelStore';
import { applyStashGate, reconcileCapturePermission } from './otpStashGate';
import { stash } from './otpStashSource';

// Named `mock*` so Jest allows the hoisted factory below to read it.
let mockAutoReadBuild = true;

jest.mock('../api/importerClient', () => ({ submitOtpUnattended: jest.fn() }));
jest.mock('./otpAutoReadStore', () => ({
  loadOtpAutoRead: jest.fn(),
  revokeOtpAutoRead: jest.fn(),
}));
jest.mock('./otpAutoSubmitStore', () => ({ loadOtpAutoSubmit: jest.fn() }));
jest.mock('./otpChannelStore', () => ({ loadOtpChannelIsApp: jest.fn() }));
jest.mock('./otpAutoReadPermission', () => ({
  checkReceiveSms: jest.fn(),
  isAutoReadBuild: () => mockAutoReadBuild,
}));
jest.mock('./otpStashSource', () => ({
  stash: { clear: jest.fn(), setEnabled: jest.fn() },
}));
jest.mock('../auth/connectionStore', () => ({
  loadConnection: () => Promise.resolve({ connectionId: 'pair-1' }),
}));

const mockSubmit = jest.mocked(submitOtpUnattended);

/**
 * A session loaded for the pairing in force now.
 * @returns The session, labelled with that pairing.
 */
function session() {
  return { baseUrl: 'https://importer.local', token: 't', pairing: currentPairing() };
}

/**
 * A code ready to send over a loaded session.
 * @param loaded - The session the code goes over.
 * @param claim - The caller's answer when the send claims its start.
 * @param open - Whether the importer is still waiting for the code.
 * @returns The send, for request `req-1`.
 */
function send(
  loaded: PairedSession,
  claim: () => boolean = () => true,
  open: () => boolean = () => true,
): CodeSend {
  return {
    session: loaded,
    requestId: 'req-1',
    code: '481920',
    claim,
    stillOpen: open,
    reserve: () => Promise.resolve(true),
    releaseClaim: () => Promise.resolve(),
  };
}

const mockAutoRead = jest.mocked(loadOtpAutoRead);
const mockAutoSubmit = jest.mocked(loadOtpAutoSubmit);
const mockChannelIsApp = jest.mocked(loadOtpChannelIsApp);
const mockCheck = jest.mocked(checkReceiveSms);
const mockRevokeAutoRead = jest.mocked(revokeOtpAutoRead);
const mockStash = jest.mocked(stash);

describe('backgroundCaptureAllowed', () => {
  it('allows capture only when both switches are on and this app collects codes', () => {
    expect(backgroundCaptureAllowed(true, true, true)).toBe(true);
  });

  it('refuses when the user turned auto-read off', () => {
    expect(backgroundCaptureAllowed(false, true, true)).toBe(false);
  });

  it('refuses when the user wants to confirm each code', () => {
    expect(backgroundCaptureAllowed(true, false, true)).toBe(false);
  });

  it('refuses when neither switch is on', () => {
    expect(backgroundCaptureAllowed(false, false, true)).toBe(false);
  });

  it('refuses when the importer collects codes over Telegram', () => {
    expect(backgroundCaptureAllowed(true, true, false)).toBe(false);
  });
});

describe('loadBackgroundCaptureAllowed', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockChannelIsApp.mockResolvedValue(true);
    mockCheck.mockResolvedValue(true);
  });

  it('allows capture when both stored preferences are on', async () => {
    mockAutoRead.mockResolvedValue(true);
    mockAutoSubmit.mockResolvedValue(true);
    await expect(loadBackgroundCaptureAllowed()).resolves.toBe('allowed');
  });

  it('refuses when the stored auto-read preference is off', async () => {
    mockAutoRead.mockResolvedValue(false);
    mockAutoSubmit.mockResolvedValue(true);
    await expect(loadBackgroundCaptureAllowed()).resolves.toBe('unknown');
  });

  it('refuses when the stored auto-submit preference is off', async () => {
    mockAutoRead.mockResolvedValue(true);
    mockAutoSubmit.mockResolvedValue(false);
    await expect(loadBackgroundCaptureAllowed()).resolves.toBe('unknown');
  });

  it('refuses on the Telegram channel even with both switches left on', async () => {
    mockAutoRead.mockResolvedValue(true);
    mockAutoSubmit.mockResolvedValue(true);
    mockChannelIsApp.mockResolvedValue(false);
    await expect(loadBackgroundCaptureAllowed()).resolves.toBe('unknown');
  });

  it('reports a grant Android explicitly refused as revoked', async () => {
    mockAutoRead.mockResolvedValue(true);
    mockAutoSubmit.mockResolvedValue(true);
    mockCheck.mockResolvedValue(false);

    await expect(loadBackgroundCaptureAllowed()).resolves.toBe('revoked');
  });

  it('keeps a grant it could not read apart from a revocation', async () => {
    mockAutoRead.mockResolvedValue(true);
    mockAutoSubmit.mockResolvedValue(true);
    mockCheck.mockResolvedValue(null);

    await expect(loadBackgroundCaptureAllowed()).resolves.toBe('unknown');
  });
});

describe('checkCapturePermission', () => {
  it('never reports a revocation on a build without the receiver', async () => {
    // Such a build never declared RECEIVE_SMS, so Android refuses it on every
    // launch; reading that as a revocation would rewrite settings that do not apply.
    mockCheck.mockResolvedValue(false);
    mockAutoReadBuild = false;
    try {
      await expect(checkCapturePermission()).resolves.toBe('unknown');
    } finally {
      mockAutoReadBuild = true;
    }
  });
});

describe('loadBackgroundCaptureHoldAllowed', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockAutoRead.mockResolvedValue(true);
    mockAutoSubmit.mockResolvedValue(true);
    mockChannelIsApp.mockResolvedValue(true);
    mockCheck.mockResolvedValue(true);
  });

  it('holds while the switches are on and the grant stands', async () => {
    await expect(loadBackgroundCaptureHoldAllowed()).resolves.toBe(true);
  });

  it('keeps holding through a grant it could not read', async () => {
    // A failed check is not evidence the user withdrew anything.
    mockCheck.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('no activity'));

    await expect(loadBackgroundCaptureHoldAllowed()).resolves.toBe(true);
    await expect(loadBackgroundCaptureHoldAllowed()).resolves.toBe(true);
  });

  it('stops holding once Android refuses the grant, whatever the switches say', async () => {
    mockCheck.mockResolvedValue(false);

    await expect(loadBackgroundCaptureHoldAllowed()).resolves.toBe(false);
  });

  it('stays shut after a startup repair whose setting could not be saved', async () => {
    // The next sync re-reads the switches; with the save lost they still say
    // on, and only the grant can keep the flag closed.
    mockCheck.mockResolvedValue(false);
    // The store fails closed: it closes capture in its turn and says so.
    mockRevokeAutoRead.mockImplementation(async (_stillRevoked, close) => {
      await close();
      return true;
    });

    await reconcileCapturePermission();
    await applyStashGate();

    expect(mockRevokeAutoRead).toHaveBeenCalledTimes(1);
    expect(mockStash.setEnabled.mock.calls).toEqual([
      [false, ''],
      [false, ''],
    ]);
  });

  it.each([
    ['auto-read is off', mockAutoRead],
    ['auto-submit is off', mockAutoSubmit],
    ['the importer collects codes over Telegram', mockChannelIsApp],
  ])('stops holding when %s, though the grant stands', async (_case, store) => {
    store.mockResolvedValue(false);

    await expect(loadBackgroundCaptureHoldAllowed()).resolves.toBe(false);
  });
});

describe('captureSendAllowed', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockAutoRead.mockResolvedValue(true);
    mockAutoSubmit.mockResolvedValue(true);
    mockChannelIsApp.mockResolvedValue(true);
    mockCheck.mockResolvedValue(true);
  });

  it('is true when every condition allows a send', async () => {
    await expect(captureSendAllowed()).resolves.toBe(true);
  });

  it.each([
    ['Android refused the grant', false],
    ['Android would not say', null],
  ])('is false when %s', async (_case, answer) => {
    mockCheck.mockResolvedValue(answer);

    await expect(captureSendAllowed()).resolves.toBe(false);
  });

  it('is false when the grant check itself failed', async () => {
    mockCheck.mockRejectedValue(new Error('no activity'));

    await expect(captureSendAllowed()).resolves.toBe(false);
  });

  it('is false when a switch is off, though the grant stands', async () => {
    mockAutoSubmit.mockResolvedValue(false);

    await expect(captureSendAllowed()).resolves.toBe(false);
  });
});

describe('submitWhileAllowed', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSubmit.mockResolvedValue({ ok: true });
  });

  /**
   * Sets every switch the gate reads.
   *
   * @param on - Whether each one reads as on.
   */
  function switches(on: boolean): void {
    mockAutoRead.mockResolvedValue(on);
    mockAutoSubmit.mockResolvedValue(on);
    mockChannelIsApp.mockResolvedValue(true);
    mockCheck.mockResolvedValue(true);
  }

  it('sends the code while the user allows background capture', async () => {
    switches(true);
    const loaded = session();
    await expect(submitWhileAllowed(send(loaded))).resolves.toEqual({ ok: true });
    expect(mockSubmit).toHaveBeenCalledWith(loaded, 'req-1', '481920');
  });

  it('refuses a revoked grant and leaves the repair to the caller that woke', async () => {
    // The repair saves a switch, which waits on the turn this check runs in.
    switches(true);
    mockCheck.mockResolvedValue(false);

    await expect(submitWhileAllowed(send(session()))).rejects.toBeInstanceOf(SendRefusedError);

    expect(mockRevokeAutoRead).not.toHaveBeenCalled();
    expect(mockSubmit).not.toHaveBeenCalled();
  });

  it('refuses an unknown grant without touching the hold flag or held messages', async () => {
    switches(true);
    mockCheck.mockResolvedValue(null);

    await expect(submitWhileAllowed(send(session()))).rejects.toBeInstanceOf(SendRefusedError);

    expect(mockRevokeAutoRead).not.toHaveBeenCalled();
    expect(mockStash.clear).not.toHaveBeenCalled();
    expect(mockStash.setEnabled).not.toHaveBeenCalled();
    expect(mockSubmit).not.toHaveBeenCalled();
  });

  it('refuses the send when the persisted claim is already held', async () => {
    switches(true);
    const reserve = jest.fn().mockResolvedValue(false);
    const releaseClaim = jest.fn().mockResolvedValue(undefined);
    const claimed = { ...send(session()), reserve, releaseClaim };

    await expect(submitWhileAllowed(claimed)).rejects.toBeInstanceOf(SendClaimedError);
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(releaseClaim).not.toHaveBeenCalled();
    expect(mockSubmit).not.toHaveBeenCalled();
  });

  it('reads a claim that could not be taken as one already held', async () => {
    // Nothing proves the claim is free, so the send may not start; and nothing
    // was taken, so there is nothing to release.
    switches(true);
    const reserve = jest.fn().mockRejectedValue(new Error('keystore locked'));
    const releaseClaim = jest.fn().mockResolvedValue(undefined);
    const failing = { ...send(session()), reserve, releaseClaim };

    await expect(submitWhileAllowed(failing)).rejects.toBeInstanceOf(SendClaimedError);
    expect(releaseClaim).not.toHaveBeenCalled();
    expect(mockSubmit).not.toHaveBeenCalled();
  });

  it('lets only one of two sends for one request reach the importer', async () => {
    // Both checks run inside the same lane, so the second sees the first's
    // claim even though both were made before either had written anything.
    switches(true);
    let claimed = false;
    const reserve = (): Promise<boolean> => {
      const answer = !claimed;
      claimed = true;
      return Promise.resolve(answer);
    };
    const first = { ...send(session()), reserve };
    const second = { ...send(session()), reserve };

    const results = await Promise.allSettled([
      submitWhileAllowed(first),
      submitWhileAllowed(second),
    ]);

    expect(mockSubmit).toHaveBeenCalledTimes(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
  });

  it('claims its start from the caller in the step that sends it', async () => {
    switches(true);
    const order: string[] = [];
    mockSubmit.mockImplementation(() => {
      order.push('sent');
      return Promise.resolve({ ok: true });
    });

    await submitWhileAllowed(
      send(session(), () => {
        order.push('claimed');
        return true;
      }),
    );

    expect(order).toEqual(['claimed', 'sent']);
  });

  it('sends nothing, and says why, once the caller has stopped waiting for it', async () => {
    switches(true);
    const releaseClaim = jest.fn().mockResolvedValue(undefined);
    const stopped = { ...send(session(), () => false), releaseClaim };

    await expect(submitWhileAllowed(stopped)).rejects.toBeInstanceOf(SendRefusedError);
    expect(releaseClaim).toHaveBeenCalledTimes(1);
    expect(mockSubmit).not.toHaveBeenCalled();
  });

  it('claims nothing once the request window closed before the send came due', async () => {
    switches(true);
    const reserve = jest.fn().mockResolvedValue(true);
    const releaseClaim = jest.fn().mockResolvedValue(undefined);
    const expired = {
      ...send(
        session(),
        () => true,
        () => false,
      ),
      reserve,
      releaseClaim,
    };

    await expect(submitWhileAllowed(expired)).rejects.toBeInstanceOf(SendRefusedError);
    expect(reserve).not.toHaveBeenCalled();
    expect(releaseClaim).not.toHaveBeenCalled();
    expect(mockSubmit).not.toHaveBeenCalled();
  });

  it('holds no claim while it waits behind a switch write', async () => {
    // A task cut off while its send is queued must leave no claim behind, and
    // the window must be read in the turn that starts the POST, not before.
    switches(true);
    let open = true;
    let releaseTurn: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    const holding = writeSwitch(() => held);
    const reserve = jest.fn().mockResolvedValue(true);
    const releaseClaim = jest.fn().mockResolvedValue(undefined);
    const sending = submitWhileAllowed({
      ...send(
        session(),
        () => true,
        () => open,
      ),
      reserve,
      releaseClaim,
    });

    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(reserve).not.toHaveBeenCalled();
    open = false;
    releaseTurn();
    await holding;

    await expect(sending).rejects.toBeInstanceOf(SendRefusedError);
    expect(reserve).not.toHaveBeenCalled();
    expect(releaseClaim).not.toHaveBeenCalled();
    expect(mockSubmit).not.toHaveBeenCalled();
  });

  it('reads the window again after taking the claim, and releases it once closed', async () => {
    // Taking the claim is a storage write, and the deadline can pass during it.
    switches(true);
    let open = true;
    const reserve = jest.fn(() => {
      open = false;
      return Promise.resolve(true);
    });
    const releaseClaim = jest.fn().mockResolvedValue(undefined);
    const sending = submitWhileAllowed({
      ...send(
        session(),
        () => true,
        () => open,
      ),
      reserve,
      releaseClaim,
    });

    await expect(sending).rejects.toBeInstanceOf(SendRefusedError);
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(releaseClaim).toHaveBeenCalledTimes(1);
    expect(mockSubmit).not.toHaveBeenCalled();
  });

  it('releases the claim when its caller stopped waiting while it was queued', async () => {
    // The caller's claim on its start is read only in the step that sends, so
    // a send queued behind another on the same request takes the claim when its
    // turn comes, sees the caller gone, and gives the claim back.
    switches(true);
    let waiting = true;
    const reserve = jest.fn().mockResolvedValue(true);
    const releaseClaim = jest.fn().mockResolvedValue(undefined);
    let releaseLane: () => void = () => undefined;
    const holding = withOtpLane(
      'req-1',
      () =>
        new Promise<void>((resolve) => {
          releaseLane = resolve;
        }),
    );
    const sending = submitWhileAllowed({
      ...send(session(), () => waiting),
      reserve,
      releaseClaim,
    });

    await Promise.resolve();
    waiting = false;
    releaseLane();
    await holding;

    await expect(sending).rejects.toBeInstanceOf(SendRefusedError);
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(releaseClaim).toHaveBeenCalledTimes(1);
    expect(mockSubmit).not.toHaveBeenCalled();
  });

  it('does not take the claim until the lane reaches the send', async () => {
    // A send queued behind another on the same request must not reserve from
    // its queue position: the request may be answered before its turn comes.
    switches(true);
    const reserve = jest.fn().mockResolvedValue(true);
    let releaseLane: () => void = () => undefined;
    const holding = withOtpLane(
      'req-1',
      () =>
        new Promise<void>((resolve) => {
          releaseLane = resolve;
        }),
    );
    const sending = submitWhileAllowed({ ...send(session()), reserve });

    await Promise.resolve();
    expect(reserve).not.toHaveBeenCalled();
    releaseLane();
    await holding;
    await sending;
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(mockSubmit).toHaveBeenCalledTimes(1);
  });

  it('claims nothing for a send the switches refuse', async () => {
    // A claim answered true tells the caller the code has left the device, so
    // asking for one ahead of a refusal would turn "never sent" into "unknown".
    // The persisted claim is not taken either, so there is nothing to release.
    switches(false);
    const claim = jest.fn(() => true);
    const reserve = jest.fn().mockResolvedValue(true);
    const releaseClaim = jest.fn().mockResolvedValue(undefined);
    const refused = { ...send(session(), claim), reserve, releaseClaim };

    await expect(submitWhileAllowed(refused)).rejects.toBeInstanceOf(SendRefusedError);
    expect(claim).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
    expect(releaseClaim).not.toHaveBeenCalled();
  });

  it('claims nothing for a send over a pairing the user has moved away from', async () => {
    switches(true);
    const loaded = session();
    changePairing();
    const claim = jest.fn(() => true);
    const reserve = jest.fn().mockResolvedValue(true);

    await expect(submitWhileAllowed({ ...send(loaded, claim), reserve })).rejects.toBeInstanceOf(
      SendRefusedError,
    );
    expect(claim).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
  });

  it('sends nothing, and says why, once capture is switched off', async () => {
    switches(false);
    await expect(submitWhileAllowed(send(session()))).rejects.toBeInstanceOf(SendRefusedError);
    expect(mockSubmit).not.toHaveBeenCalled();
  });

  it('treats a switch read that failed as switched off', async () => {
    // Any other error would read as a send whose fate is unknown, and spend a
    // code that never left the device.
    switches(true);
    mockAutoRead.mockRejectedValue(new Error('keystore locked'));
    const claim = jest.fn(() => true);

    await expect(submitWhileAllowed(send(session(), claim))).rejects.toBeInstanceOf(
      SendRefusedError,
    );
    expect(claim).not.toHaveBeenCalled();
    expect(mockSubmit).not.toHaveBeenCalled();
  });

  it('decides on a switch-off that was being stored when the send came due', async () => {
    // The capture read the switches before it fetched the request it answers,
    // and the user may have said no in between.
    switches(true);
    let stored: () => void = () => undefined;
    const write = new Promise<void>((resolve) => {
      stored = resolve;
    });
    const storing = writeSwitch(async () => {
      await write;
      switches(false);
    });
    const sending = submitWhileAllowed(send(session()));
    stored();
    await storing;

    await expect(sending).rejects.toBeInstanceOf(SendRefusedError);
    expect(mockSubmit).not.toHaveBeenCalled();
  });

  it('sends nothing over a session loaded before the user signed in elsewhere or disconnected', async () => {
    switches(true);
    const loaded = session();
    changePairing();

    await expect(submitWhileAllowed(send(loaded))).rejects.toBeInstanceOf(SendRefusedError);
    expect(mockSubmit).not.toHaveBeenCalled();
  });

  it('decides on a pairing change made while the switches were being read', async () => {
    let reading = false;
    let answer: (on: boolean) => void = () => undefined;
    mockAutoRead.mockImplementation(() => {
      reading = true;
      return new Promise<boolean>((resolve) => {
        answer = resolve;
      });
    });
    mockAutoSubmit.mockResolvedValue(true);
    mockChannelIsApp.mockResolvedValue(true);
    // Granted, so the pairing check is the only thing left to refuse the send.
    mockCheck.mockResolvedValue(true);
    const sending = submitWhileAllowed(send(session()));
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(reading).toBe(true);
    changePairing();
    answer(true);

    await expect(sending).rejects.toBeInstanceOf(SendRefusedError);
    expect(mockSubmit).not.toHaveBeenCalled();
  });

  it('waits for a foreground submission of the same request before sending', async () => {
    switches(true);
    let release: () => void = () => undefined;
    const foreground = withOtpLane(
      'req-1',
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const sending = submitWhileAllowed(send(session()));
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });

    expect(mockSubmit).not.toHaveBeenCalled();

    release();
    await foreground;
    await expect(sending).resolves.toEqual({ ok: true });
    expect(mockSubmit).toHaveBeenCalledTimes(1);
  });

  it('rechecks the switches when the shared lane reaches the send', async () => {
    switches(true);
    let release: () => void = () => undefined;
    const foreground = withOtpLane(
      'req-1',
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const sending = submitWhileAllowed(send(session()));
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });

    switches(false);
    release();
    await foreground;

    await expect(sending).rejects.toBeInstanceOf(SendRefusedError);
    expect(mockSubmit).not.toHaveBeenCalled();
  });
});
