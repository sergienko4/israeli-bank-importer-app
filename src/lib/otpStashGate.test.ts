/**
 * Covers the flag the native receiver reads before it holds anything.
 *
 * The receiver runs with no JavaScript alive, so it cannot ask whether the user
 * still wants messages held. It reads a flag instead, and this keeps that flag
 * honest.
 */
import { loadBackgroundCaptureHoldAllowed } from './otpBackgroundGate';
import {
  applyStashGate,
  forgetHeldMessages,
  keepStashGateClosed,
  syncStashGate,
} from './otpStashGate';
import { stash } from './otpStashSource';

jest.mock('./otpBackgroundGate', () => ({ loadBackgroundCaptureHoldAllowed: jest.fn() }));
jest.mock('./otpStashSource', () => ({ stash: { setEnabled: jest.fn(), clear: jest.fn() } }));

function ports(allowed: boolean): {
  isAllowed: jest.Mock<Promise<boolean>, []>;
  setEnabled: jest.Mock<undefined, [boolean]>;
} {
  return {
    isAllowed: jest.fn<Promise<boolean>, []>().mockResolvedValue(allowed),
    setEnabled: jest.fn<undefined, [boolean]>(),
  };
}

describe('syncStashGate', () => {
  it('lets the receiver hold messages while both switches are on', async () => {
    const p = ports(true);
    await expect(syncStashGate(p)).resolves.toEqual({ allowed: true, pushed: true });
    expect(p.setEnabled).toHaveBeenCalledWith(true);
  });

  it('stops the receiver holding messages once a switch is off', async () => {
    const p = ports(false);
    await expect(syncStashGate(p)).resolves.toEqual({ allowed: false, pushed: true });
    expect(p.setEnabled).toHaveBeenCalledWith(false);
  });

  it('stops holding when the switches cannot be read', async () => {
    // A keystore that will not answer must not leave a receiver quietly
    // collecting messages the user may already have said no to.
    const p = ports(true);
    p.isAllowed.mockRejectedValue(new Error('keystore unavailable'));
    await expect(syncStashGate(p)).resolves.toEqual({ allowed: false, pushed: false });
    expect(p.setEnabled).toHaveBeenCalledWith(false);
  });

  it('survives a device with no receiver to tell', async () => {
    const p = ports(true);
    p.setEnabled.mockImplementation(() => {
      throw new Error('no native module');
    });
    await expect(syncStashGate(p)).resolves.toEqual({ allowed: false, pushed: false });
  });

  // The fallback writes "off" rather than what the preferences asked for, so the
  // flag no longer stands for the switches. Calling that a push would let the
  // auto-read switch claim a receiver that is holding nothing.
  it('does not call a fallback write a push', async () => {
    const p = ports(true);
    p.setEnabled.mockImplementationOnce(() => {
      throw new Error('no context');
    });
    await expect(syncStashGate(p)).resolves.toEqual({ allowed: false, pushed: false });
    expect(p.setEnabled).toHaveBeenNthCalledWith(2, false);
  });
});

describe('applyStashGate', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('closes the flag without reading the stores when forced off', async () => {
    // A failed channel clear leaves the old importer's "app" value behind, so
    // the gate must not ask the stores what they say: they would re-arm it.
    const mockAllowed = jest.mocked(loadBackgroundCaptureHoldAllowed);
    const mockSet = jest.mocked(stash.setEnabled);
    mockAllowed.mockResolvedValue(true);

    await expect(applyStashGate(true)).resolves.toEqual({ allowed: false, pushed: true });
    expect(mockAllowed).not.toHaveBeenCalled();
    expect(mockSet).toHaveBeenCalledWith(false);
  });

  /**
   * Holds the next store read until the test answers it.
   * @returns The function that answers the read.
   */
  function heldRead(): (allowed: boolean) => void {
    let answer: (allowed: boolean) => void = () => undefined;
    jest.mocked(loadBackgroundCaptureHoldAllowed).mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        answer = resolve;
      }),
    );
    return (allowed) => {
      answer(allowed);
    };
  }

  it('does not let an older read re-open a flag a forced close shut', async () => {
    // A Disconnect forces the flag off while an earlier switch sync is still
    // reading; that read's "on" must not land after the close.
    const answer = heldRead();
    const older = applyStashGate();
    const forced = applyStashGate(true);
    answer(true);

    const closed = { allowed: false, pushed: true };
    await expect(Promise.all([older, forced])).resolves.toEqual([closed, closed]);
    expect(jest.mocked(stash.setEnabled).mock.calls).toEqual([[false]]);
  });

  it('lets only the newest of two reads write the flag', async () => {
    const answerOlder = heldRead();
    const answerNewer = heldRead();
    const older = applyStashGate();
    const newer = applyStashGate();
    answerNewer(true);
    await newer;
    answerOlder(false);

    await expect(older).resolves.toEqual({ allowed: true, pushed: true });
    expect(jest.mocked(stash.setEnabled).mock.calls).toEqual([[true]]);
  });

  it('writes a forced close even when a newer read has started', async () => {
    // Off is never the unsafe answer, so a newer sync must not cancel it.
    const answer = heldRead();
    const forced = applyStashGate(true);
    const later = applyStashGate();
    answer(true);

    await expect(forced).resolves.toEqual({ allowed: false, pushed: true });
    await expect(later).resolves.toEqual({ allowed: true, pushed: true });
    expect(jest.mocked(stash.setEnabled).mock.calls).toEqual([[false], [true]]);
  });

  it('settles every overtaken caller once a forced close starts, stalled read or not', async () => {
    // The newer read stalls on the store and never answers; a Disconnect then
    // closes the flag. Both callers must be told that, without waiting on the
    // stalled read: a channel save waiting on one would block the next save.
    const answerOlder = heldRead();
    heldRead();
    const older = applyStashGate();
    const stalled = applyStashGate();
    answerOlder(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const forced = applyStashGate(true);

    const closed = { allowed: false, pushed: true };
    const waiting = new Promise((resolve) => setTimeout(resolve, 0, 'still waiting'));
    await expect(forced).resolves.toEqual(closed);
    const settled = Promise.race([Promise.all([older, stalled]), waiting]);
    await expect(settled).resolves.toEqual([closed, closed]);
    expect(jest.mocked(stash.setEnabled).mock.calls).toEqual([[false]]);
  });

  it('settles a read overtaken by a forced close even if a stalled read follows at once', async () => {
    // A channel save is waiting on the first read when an opt-out closes the
    // flag and another switch sync starts in the same turn and stalls. The
    // close decided the save's answer; the stalled read must not hold it.
    heldRead();
    heldRead();
    const saving = applyStashGate();
    const forced = applyStashGate(true);
    const stalled = applyStashGate();

    const closed = { allowed: false, pushed: true };
    const waiting = new Promise((resolve) => setTimeout(resolve, 0, 'still waiting'));
    await expect(Promise.race([saving, waiting])).resolves.toEqual(closed);
    await expect(forced).resolves.toEqual(closed);
    await expect(Promise.race([stalled, waiting])).resolves.toBe('still waiting');
  });
});

describe('keepStashGateClosed', () => {
  const closed = { allowed: false, pushed: true };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(loadBackgroundCaptureHoldAllowed).mockResolvedValue(true);
  });

  it('closes a sync that starts while a pairing change is under way', async () => {
    // The stores still name the outgoing pairing, so reading them could
    // re-open the flag the change has just closed.
    await expect(keepStashGateClosed(() => applyStashGate())).resolves.toEqual(closed);
    expect(loadBackgroundCaptureHoldAllowed).not.toHaveBeenCalled();
    expect(jest.mocked(stash.setEnabled).mock.calls).toEqual([[false]]);
  });

  it.each([
    ['finishes', () => Promise.resolve()],
    ['fails', () => Promise.reject(new Error('keystore unavailable'))],
  ])('reads the stores again once a pairing change %s', async (_label, work) => {
    await keepStashGateClosed(work).catch(() => undefined);

    await expect(applyStashGate()).resolves.toEqual({ allowed: true, pushed: true });
    expect(jest.mocked(stash.setEnabled).mock.calls).toEqual([[true]]);
  });
});

describe('forgetHeldMessages', () => {
  it('reports a clear the stash confirmed', async () => {
    jest.mocked(stash.clear).mockResolvedValueOnce(undefined);
    await expect(forgetHeldMessages()).resolves.toBe(true);
  });

  it('reports a clear that failed instead of throwing', async () => {
    // Migrating a legacy pairing stores its id only after a confirmed clear,
    // so a failure must reach the caller rather than read as success.
    jest.mocked(stash.clear).mockRejectedValueOnce(new Error('storage unavailable'));
    await expect(forgetHeldMessages()).resolves.toBe(false);
  });
});
