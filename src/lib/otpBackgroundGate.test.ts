import { submitOtpUnattended } from '../api/importerClient';
import { withOtpLane } from '../api/writeQueue';
import { changePairing, currentPairing } from '../auth/pairingGeneration';
import { checkReceiveSms } from './otpAutoReadPermission';
import { loadOtpAutoRead, saveOtpAutoRead } from './otpAutoReadStore';
import { loadOtpAutoSubmit } from './otpAutoSubmitStore';
import {
  backgroundCaptureAllowed,
  captureSendAllowed,
  loadBackgroundCaptureAllowed,
  loadBackgroundCaptureHoldAllowed,
  reconcileCapturePermission,
  revokeCapture,
  submitWhileAllowed,
} from './otpBackgroundGate';
import type { CodeSend, PairedSession } from './otpBackgroundSubmit';
import { SendClaimedError } from './otpBackgroundSubmit';
import { SendRefusedError, writeSwitch } from './otpCaptureSwitch';
import { loadOtpChannelIsApp } from './otpChannelStore';
import { stash } from './otpStashSource';

jest.mock('../api/importerClient', () => ({ submitOtpUnattended: jest.fn() }));
jest.mock('./otpAutoReadStore', () => ({
  loadOtpAutoRead: jest.fn(),
  saveOtpAutoRead: jest.fn(),
}));
jest.mock('./otpAutoSubmitStore', () => ({ loadOtpAutoSubmit: jest.fn() }));
jest.mock('./otpChannelStore', () => ({ loadOtpChannelIsApp: jest.fn() }));
jest.mock('./otpAutoReadPermission', () => ({
  checkReceiveSms: jest.fn(),
  isAutoReadBuild: () => true,
}));
jest.mock('./otpStashSource', () => ({
  stash: { clear: jest.fn(), setEnabled: jest.fn() },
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
 * @returns The send, for request `req-1`.
 */
function send(loaded: PairedSession, claim: () => boolean = () => true): CodeSend {
  return {
    session: loaded,
    requestId: 'req-1',
    code: '481920',
    claim,
    reserve: () => Promise.resolve(true),
    releaseClaim: () => Promise.resolve(),
  };
}

const mockAutoRead = jest.mocked(loadOtpAutoRead);
const mockAutoSubmit = jest.mocked(loadOtpAutoSubmit);
const mockChannelIsApp = jest.mocked(loadOtpChannelIsApp);
const mockCheck = jest.mocked(checkReceiveSms);
const mockSaveAutoRead = jest.mocked(saveOtpAutoRead);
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

  it('does not probe the grant for the hold flag', async () => {
    mockAutoRead.mockResolvedValue(true);
    mockAutoSubmit.mockResolvedValue(true);

    await expect(loadBackgroundCaptureHoldAllowed()).resolves.toBe(true);
    expect(mockCheck).not.toHaveBeenCalled();
  });
});

describe('captureSendAllowed', () => {
  it('is true only for the full allowed state', async () => {
    mockAutoRead.mockResolvedValue(true);
    mockAutoSubmit.mockResolvedValue(true);
    mockChannelIsApp.mockResolvedValue(true);
    mockCheck.mockResolvedValue(true);

    await expect(captureSendAllowed()).resolves.toBe(true);
  });
});

describe('reconcileCapturePermission', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('repairs a revoked grant', async () => {
    mockAutoRead.mockResolvedValue(true);
    mockAutoSubmit.mockResolvedValue(true);
    mockChannelIsApp.mockResolvedValue(true);
    mockCheck.mockResolvedValue(false);

    await reconcileCapturePermission();

    expect(mockSaveAutoRead).toHaveBeenCalledWith(false);
    expect(mockStash.setEnabled).toHaveBeenCalledWith(false, '');
  });

  it('leaves an unknown grant and the held messages alone', async () => {
    mockAutoRead.mockResolvedValue(true);
    mockAutoSubmit.mockResolvedValue(true);
    mockChannelIsApp.mockResolvedValue(true);
    mockCheck.mockResolvedValue(null);

    await reconcileCapturePermission();

    expect(mockSaveAutoRead).not.toHaveBeenCalled();
    expect(mockStash.clear).not.toHaveBeenCalled();
  });

  it('resumes once the grant is back and the user switches on', async () => {
    mockAutoRead.mockResolvedValue(true);
    mockAutoSubmit.mockResolvedValue(true);
    mockChannelIsApp.mockResolvedValue(true);
    mockCheck.mockResolvedValue(true);

    await expect(captureSendAllowed()).resolves.toBe(true);
  });
});

describe('revokeCapture', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('persists the setting off, drops held messages and closes the flag', async () => {
    await revokeCapture();

    expect(mockSaveAutoRead).toHaveBeenCalledWith(false);
    expect(mockStash.clear).toHaveBeenCalledTimes(1);
    expect(mockStash.setEnabled).toHaveBeenCalledWith(false, '');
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

  it('repairs a revoked grant and sends nothing', async () => {
    switches(true);
    mockCheck.mockResolvedValue(false);

    await expect(submitWhileAllowed(send(session()))).rejects.toBeInstanceOf(SendRefusedError);

    expect(mockSaveAutoRead).toHaveBeenCalledWith(false);
    expect(mockStash.clear).toHaveBeenCalledTimes(1);
    expect(mockStash.setEnabled).toHaveBeenCalledWith(false, '');
    expect(mockSubmit).not.toHaveBeenCalled();
  });

  it('refuses an unknown grant without touching the hold flag or held messages', async () => {
    switches(true);
    mockCheck.mockResolvedValue(null);

    await expect(submitWhileAllowed(send(session()))).rejects.toBeInstanceOf(SendRefusedError);

    expect(mockSaveAutoRead).not.toHaveBeenCalled();
    expect(mockStash.clear).not.toHaveBeenCalled();
    expect(mockStash.setEnabled).not.toHaveBeenCalled();
    expect(mockSubmit).not.toHaveBeenCalled();
  });

  it('refuses the send when the persisted claim is already held', async () => {
    switches(true);
    const reserve = jest.fn().mockResolvedValue(false);
    const claimed = { ...send(session()), reserve };

    await expect(submitWhileAllowed(claimed)).rejects.toBeInstanceOf(SendClaimedError);
    expect(reserve).toHaveBeenCalledTimes(1);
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

  it('does not take the claim until the lane reaches the send', async () => {
    // A drain can stop waiting while its send is still queued behind another
    // request. The send must not reserve from the queue position: when its turn
    // comes it sees the stopped claim and releases what it took.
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
    // The persisted claim taken by the reserve is released again.
    switches(false);
    const claim = jest.fn(() => true);
    const releaseClaim = jest.fn().mockResolvedValue(undefined);
    const refused = { ...send(session(), claim), releaseClaim };

    await expect(submitWhileAllowed(refused)).rejects.toBeInstanceOf(SendRefusedError);
    expect(claim).not.toHaveBeenCalled();
    expect(releaseClaim).toHaveBeenCalledTimes(1);
  });

  it('claims nothing for a send over a pairing the user has moved away from', async () => {
    switches(true);
    const loaded = session();
    changePairing();
    const claim = jest.fn(() => true);

    await expect(submitWhileAllowed(send(loaded, claim))).rejects.toBeInstanceOf(SendRefusedError);
    expect(claim).not.toHaveBeenCalled();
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
