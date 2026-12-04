import type { PendingOtpRequest } from '../api/otp';
import { changePairing, currentPairing } from '../auth/pairingGeneration';
import { autoReadWindowDeadline, syncAutoReadWindow, type WindowOwner } from './otpAutoReadWindow';
import { loadBackgroundCaptureHoldAllowed } from './otpBackgroundGate';
import { applyStashGate, keepStashGateClosed } from './otpStashGate';

// Named `mock*` so Jest allows the hoisted factory below to close over them.
// The factory delegates through arrows because it runs during the import phase,
// before these consts are initialised.
const mockOpenWindow = jest.fn();
const mockCloseWindow = jest.fn();

jest.mock('./otpBackgroundGate', () => ({ loadBackgroundCaptureHoldAllowed: jest.fn() }));
jest.mock('./otpStashSource', () => ({ stash: { setEnabled: jest.fn() } }));
jest.mock('../../modules/otp-sms-consent/src/OtpSmsConsentModule', () => ({
  __esModule: true,
  default: {
    openAutoReadWindow: (deadline: number, connectionId: string) => {
      mockOpenWindow(deadline, connectionId);
    },
    closeAutoReadWindow: () => {
      mockCloseWindow();
    },
  },
}));

const mockAllowed = jest.mocked(loadBackgroundCaptureHoldAllowed);

const NOW = 1_700_000_000_000;

function request(id: string, msFromNow: number): PendingOtpRequest {
  return { id, bankId: 'onezero', createdAt: NOW, deadline: NOW + msFromNow };
}

/**
 * The pairing in force now, as a poll under it would name it.
 * @param connectionId - The stored pairing id.
 * @returns The owner a window sync takes.
 */
function owner(connectionId = 'pair-1'): WindowOwner {
  return { connectionId, pairing: currentPairing() };
}

describe('autoReadWindowDeadline', () => {
  it('is closed when nothing is pending', () => {
    expect(autoReadWindowDeadline([], NOW)).toBeNull();
  });

  it('is closed when every pending request has already expired', () => {
    expect(autoReadWindowDeadline([request('a', -1)], NOW)).toBeNull();
  });

  it('opens until the deadline of a live request', () => {
    expect(autoReadWindowDeadline([request('a', 60_000)], NOW)).toBe(NOW + 60_000);
  });

  it('follows the longest deadline, so no pending request is missed', () => {
    const deadline = autoReadWindowDeadline([request('a', 30_000), request('b', 90_000)], NOW);
    expect(deadline).toBe(NOW + 90_000);
  });

  it('ignores an expired request alongside a live one', () => {
    const deadline = autoReadWindowDeadline([request('a', -5_000), request('b', 30_000)], NOW);
    expect(deadline).toBe(NOW + 30_000);
  });

  it('caps a far-future deadline so a stuck request cannot hold it open', () => {
    const deadline = autoReadWindowDeadline([request('a', 48 * 60 * 60 * 1000)], NOW);
    expect(deadline).toBe(NOW + 10 * 60 * 1000);
  });

  it('stays closed on a poll after the request stopped being answerable', () => {
    const later = NOW + 11 * 60 * 1000;

    expect(autoReadWindowDeadline([request('a', 48 * 60 * 60 * 1000)], later)).toBeNull();
  });

  it('ignores a request the importer says was raised in the future', () => {
    const future = {
      ...request('a', 48 * 60 * 60 * 1000),
      createdAt: NOW + 5 * 60 * 1000,
    };

    expect(autoReadWindowDeadline([future], NOW)).toBeNull();
  });

  it('ignores a request with a non-finite time', () => {
    const broken = { ...request('a', 60_000), createdAt: Number.NaN };
    const noDeadline = { ...request('a', 60_000), deadline: Number.POSITIVE_INFINITY };

    expect(autoReadWindowDeadline([broken], NOW)).toBeNull();
    expect(autoReadWindowDeadline([noDeadline], NOW)).toBeNull();
  });

  it('closes exactly at createdAt + the cap', () => {
    const atCap = { ...request('a', 48 * 60 * 60 * 1000), createdAt: NOW - 10 * 60 * 1000 };

    expect(autoReadWindowDeadline([atCap], NOW)).toBeNull();
  });
});

describe('syncAutoReadWindow', () => {
  beforeEach(() => {
    jest.resetAllMocks();
  });

  it('opens the window when a code is expected and both switches are on', async () => {
    mockAllowed.mockResolvedValue(true);
    await syncAutoReadWindow([request('a', 60_000)], owner(), NOW);
    expect(mockOpenWindow).toHaveBeenCalledWith(NOW + 60_000, 'pair-1');
  });

  it('keeps the window shut on a binary that cannot record its pairing', async () => {
    // Such a binary would pass messages on with no owner, which no send may use.
    const calls: number[] = [];
    mockOpenWindow.mockImplementation((deadline: number, connectionId?: string) => {
      if (connectionId !== undefined) throw new Error('too many arguments');
      calls.push(deadline);
    });
    mockAllowed.mockResolvedValue(true);

    await syncAutoReadWindow([request('a', 60_000)], owner(), NOW);

    expect(calls).toEqual([]);
    expect(mockCloseWindow).toHaveBeenCalledTimes(1);
  });

  it('closes the window when the pairing has no id', async () => {
    mockAllowed.mockResolvedValue(true);
    await syncAutoReadWindow([request('a', 60_000)], owner(''), NOW);
    expect(mockOpenWindow).not.toHaveBeenCalled();
    expect(mockCloseWindow).toHaveBeenCalledTimes(1);
  });

  it('does not let a stale close override a newer open', async () => {
    let refuse: (value: boolean) => void = () => undefined;
    mockAllowed.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        refuse = resolve;
      }),
    );
    mockAllowed.mockResolvedValueOnce(true);

    const stale = syncAutoReadWindow([request('a', 60_000)], owner(), NOW);
    await syncAutoReadWindow([request('a', 60_000)], owner(), NOW);
    refuse(false);
    await stale;

    expect(mockOpenWindow).toHaveBeenCalledWith(NOW + 60_000, 'pair-1');
    expect(mockCloseWindow).not.toHaveBeenCalled();
  });

  it('closes the window when no pairing owns the requests', async () => {
    mockAllowed.mockResolvedValue(true);

    await syncAutoReadWindow([request('a', 60_000)], null, NOW);

    expect(mockOpenWindow).not.toHaveBeenCalled();
    expect(mockCloseWindow).toHaveBeenCalledTimes(1);
    expect(mockAllowed).not.toHaveBeenCalled();
  });

  it('keeps the window shut for requests read under a pairing since replaced', async () => {
    // The stored pairing may already be the new one; binding the old pairing's
    // requests to it would let its messages answer a scrape it never ran.
    mockAllowed.mockResolvedValue(true);
    const polled = owner();
    changePairing();

    await syncAutoReadWindow([request('a', 60_000)], polled, NOW);

    expect(mockOpenWindow).not.toHaveBeenCalled();
    expect(mockCloseWindow).toHaveBeenCalledTimes(1);
  });

  it('keeps the window shut when the pairing changes while the switches are read', async () => {
    // The poll that read these requests landed before the change; by the time
    // the switches answer, opening would bind its requests to the new pairing.
    let answer: (value: boolean) => void = () => undefined;
    mockAllowed.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        answer = resolve;
      }),
    );

    const sync = syncAutoReadWindow([request('a', 60_000)], owner(), NOW);
    changePairing();
    answer(true);
    await sync;

    expect(mockOpenWindow).not.toHaveBeenCalled();
    expect(mockCloseWindow).toHaveBeenCalledTimes(1);
  });

  it('keeps the window shut while the user has a switch off', async () => {
    // Android leaves RECEIVE_SMS granted once answered, so this preference is
    // the only thing that can stop the receiver examining messages.
    mockAllowed.mockResolvedValue(false);
    await syncAutoReadWindow([request('a', 60_000)], owner(), NOW);
    expect(mockOpenWindow).not.toHaveBeenCalled();
    expect(mockCloseWindow).toHaveBeenCalledTimes(1);
  });

  it('closes the window when nothing is pending, without consulting the switches', async () => {
    mockAllowed.mockResolvedValue(true);
    await syncAutoReadWindow([], owner(), NOW);
    expect(mockCloseWindow).toHaveBeenCalledTimes(1);
    expect(mockAllowed).not.toHaveBeenCalled();
  });

  it('lets the newest call win when an older one is still reading the switches', async () => {
    // The poll and the screen teardown both call this. If the teardown's close
    // lands first, the poll's stale open must not put the window back and leave
    // the receiver examining messages for a scrape nobody is watching.
    let allow: (value: boolean) => void = () => undefined;
    mockAllowed.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        allow = resolve;
      }),
    );

    const stale = syncAutoReadWindow([request('a', 60_000)], owner(), NOW);
    await syncAutoReadWindow([], null, NOW);
    allow(true);
    await stale;

    expect(mockOpenWindow).not.toHaveBeenCalled();
    expect(mockCloseWindow).toHaveBeenCalledTimes(1);
  });

  it('does not reopen a window an opt-out shut while it was reading the switches', async () => {
    // Turning capture off shuts the window natively. A poll that read the
    // switches before the opt-out landed must not open it again.
    let allow: (value: boolean) => void = () => undefined;
    mockAllowed.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        allow = resolve;
      }),
    );

    const stale = syncAutoReadWindow([request('a', 60_000)], owner(), NOW);
    await applyStashGate(true);
    allow(true);
    await stale;

    expect(mockOpenWindow).not.toHaveBeenCalled();
  });

  it('does not reopen a window a sync that read the switches off shut meanwhile', async () => {
    // An ordinary sync that reads the switches off writes off as well, and that
    // write shuts the window just as a forced close does.
    let allow: (value: boolean) => void = () => undefined;
    mockAllowed.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        allow = resolve;
      }),
    );
    mockAllowed.mockResolvedValueOnce(false);

    const stale = syncAutoReadWindow([request('a', 60_000)], owner(), NOW);
    await applyStashGate();
    allow(true);
    await stale;

    expect(mockOpenWindow).not.toHaveBeenCalled();
  });

  it('keeps the window shut for a poll that starts during a pairing change', async () => {
    // The change has already closed the gate, but until it cleans up the
    // switches can still name the outgoing importer's channel.
    mockAllowed.mockResolvedValueOnce(true);

    await keepStashGateClosed(() => syncAutoReadWindow([request('a', 60_000)], owner(), NOW));

    expect(mockOpenWindow).not.toHaveBeenCalled();
    expect(mockCloseWindow).toHaveBeenCalledTimes(1);
  });
});
