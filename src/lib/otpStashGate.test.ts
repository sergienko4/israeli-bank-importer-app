/**
 * Covers the flag the native receiver reads before it holds anything.
 *
 * The receiver runs with no JavaScript alive, so it cannot ask whether the user
 * still wants messages held. It reads a flag instead, and this keeps that flag
 * honest.
 */
import * as SecureStore from 'expo-secure-store';

import { type Connection, loadConnection } from '../auth/connectionStore';
import { checkReceiveSms } from './otpAutoReadPermission';
import { loadOtpAutoRead, saveOtpAutoRead } from './otpAutoReadStore';
import { loadBackgroundCaptureHoldAllowed } from './otpBackgroundGate';
import {
  applyStashGate,
  forgetHeldMessages,
  keepStashGateClosed,
  reconcileCapturePermission,
  revokeCapture,
  syncStashGate,
} from './otpStashGate';
import { stash } from './otpStashSource';

// Named `mock*` so Jest allows the hoisted factory below to read it.
let mockAutoReadBuild = true;

// The repair runs for real: its setting store and grant check are mocked only
// at the keystore and the Android permission API.
jest.mock('./otpBackgroundGate', () => ({
  ...jest.requireActual<Record<string, unknown>>('./otpBackgroundGate'),
  loadBackgroundCaptureHoldAllowed: jest.fn(),
}));
jest.mock('./otpStashSource', () => ({ stash: { setEnabled: jest.fn(), clear: jest.fn() } }));
jest.mock('./otpAutoReadPermission', () => ({
  checkReceiveSms: jest.fn(),
  isAutoReadBuild: () => mockAutoReadBuild,
}));
jest.mock('expo-secure-store');

/**
 * Lets every promise already settled run its continuations.
 *
 * @returns Once the microtask queue has drained.
 */
function nextTurn(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(() => {
      resolve();
    });
  });
}

/** Backs the secure-store mock with a plain record for the current test. */
function wireSecureStore(): void {
  const store: Record<string, string> = {};
  jest.mocked(SecureStore.setItemAsync).mockImplementation((key, value) => {
    store[key] = value;
    return Promise.resolve();
  });
  jest
    .mocked(SecureStore.getItemAsync)
    .mockImplementation((key) => Promise.resolve(store[key] ?? null));
}
jest.mock('../auth/connectionStore', () => ({ loadConnection: jest.fn() }));

const PAIRED: Connection = {
  connectionId: 'pair-1',
  baseUrl: 'https://importer.example',
  accessToken: 'access',
  refreshToken: 'refresh',
  expiresAt: 0,
};

function ports(allowed: boolean): {
  isAllowed: jest.Mock<Promise<boolean>, []>;
  connectionId: jest.Mock<Promise<string>, []>;
  setEnabled: jest.Mock<undefined, [boolean, string]>;
} {
  return {
    isAllowed: jest.fn<Promise<boolean>, []>().mockResolvedValue(allowed),
    connectionId: jest.fn<Promise<string>, []>().mockResolvedValue('pair-1'),
    setEnabled: jest.fn<undefined, [boolean, string]>(),
  };
}

describe('syncStashGate', () => {
  it('lets the receiver hold messages while both switches are on', async () => {
    const p = ports(true);
    await expect(syncStashGate(p)).resolves.toEqual({ allowed: true, pushed: true });
    expect(p.setEnabled).toHaveBeenCalledWith(true, 'pair-1');
  });

  it('stops the receiver holding messages once a switch is off', async () => {
    const p = ports(false);
    await expect(syncStashGate(p)).resolves.toEqual({ allowed: false, pushed: true });
    expect(p.setEnabled).toHaveBeenCalledWith(false, '');
  });

  it('stops holding when the switches cannot be read', async () => {
    // A keystore that will not answer must not leave a receiver quietly
    // collecting messages the user may already have said no to.
    const p = ports(true);
    p.isAllowed.mockRejectedValue(new Error('keystore unavailable'));
    await expect(syncStashGate(p)).resolves.toEqual({ allowed: false, pushed: false });
    expect(p.setEnabled).toHaveBeenCalledWith(false, '');
  });

  it('stops holding when the pairing cannot be read', async () => {
    // Without the id, nothing held could be attributed to this pairing.
    const p = ports(true);
    p.connectionId.mockRejectedValue(new Error('keystore unavailable'));
    await expect(syncStashGate(p)).resolves.toEqual({ allowed: false, pushed: false });
    expect(p.setEnabled).toHaveBeenCalledWith(false, '');
  });

  it('survives a device with no receiver to tell', async () => {
    const p = ports(true);
    p.setEnabled.mockImplementation(() => {
      throw new Error('no native module');
    });
    await expect(syncStashGate(p)).resolves.toEqual({ allowed: false, pushed: false });
  });

  it('refuses to hold for a pairing with no id', async () => {
    const p = ports(true);
    p.connectionId.mockResolvedValue('');

    await expect(syncStashGate(p)).resolves.toEqual({ allowed: false, pushed: true });
    expect(p.setEnabled).toHaveBeenCalledWith(false, '');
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
    expect(p.setEnabled).toHaveBeenNthCalledWith(2, false, '');
  });
});

describe('applyStashGate', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(loadConnection).mockResolvedValue(PAIRED);
  });

  it('closes the flag without reading the stores when forced off', async () => {
    // A failed channel clear leaves the old importer's "app" value behind, so
    // the gate must not ask the stores what they say: they would re-arm it.
    // Nor may it wait on the pairing lookup, which here never answers.
    const mockAllowed = jest.mocked(loadBackgroundCaptureHoldAllowed);
    const mockSet = jest.mocked(stash.setEnabled);
    mockAllowed.mockResolvedValue(true);
    jest.mocked(loadConnection).mockReturnValue(new Promise(() => undefined));

    const waiting = new Promise((resolve) => setTimeout(resolve, 0, 'still waiting'));
    const closed = { allowed: false, pushed: true };
    await expect(Promise.race([applyStashGate(true), waiting])).resolves.toEqual(closed);
    expect(mockAllowed).not.toHaveBeenCalled();
    expect(mockSet).toHaveBeenCalledWith(false, '');
  });

  it.each([
    ['a pairing stored before ids', { ...PAIRED, connectionId: undefined }],
    ['no pairing at all', null],
  ])('keeps holding off for %s', async (_label, stored) => {
    // Nothing held could name its pairing, so no drain could ever send it.
    jest.mocked(loadBackgroundCaptureHoldAllowed).mockResolvedValue(true);
    jest.mocked(loadConnection).mockResolvedValue(stored);

    await expect(applyStashGate()).resolves.toEqual({ allowed: false, pushed: true });
    expect(jest.mocked(stash.setEnabled).mock.calls).toEqual([[false, '']]);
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
    expect(jest.mocked(stash.setEnabled).mock.calls).toEqual([[false, '']]);
  });

  it('does not let a stalled pairing lookup re-open a flag a forced close shut', async () => {
    // The switches answer at once but the pairing lookup lags, and a Disconnect
    // closes the flag meanwhile. The id it finds, landing after the close, must
    // not re-open holding for the pairing being removed.
    let answerLookup: (connection: Connection) => void = () => undefined;
    jest.mocked(loadBackgroundCaptureHoldAllowed).mockResolvedValue(true);
    jest.mocked(loadConnection).mockReturnValueOnce(
      new Promise<Connection>((resolve) => {
        answerLookup = resolve;
      }),
    );
    const older = applyStashGate();
    const forced = applyStashGate(true);
    answerLookup(PAIRED);

    const closed = { allowed: false, pushed: true };
    await expect(Promise.all([older, forced])).resolves.toEqual([closed, closed]);
    expect(jest.mocked(stash.setEnabled).mock.calls).toEqual([[false, '']]);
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
    expect(jest.mocked(stash.setEnabled).mock.calls).toEqual([[true, 'pair-1']]);
  });

  it('writes a forced close even when a newer read has started', async () => {
    // Off is never the unsafe answer, so a newer sync must not cancel it.
    const answer = heldRead();
    const forced = applyStashGate(true);
    const later = applyStashGate();
    answer(true);

    await expect(forced).resolves.toEqual({ allowed: false, pushed: true });
    await expect(later).resolves.toEqual({ allowed: true, pushed: true });
    expect(jest.mocked(stash.setEnabled).mock.calls).toEqual([
      [false, ''],
      [true, 'pair-1'],
    ]);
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
    expect(jest.mocked(stash.setEnabled).mock.calls).toEqual([[false, '']]);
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
    jest.mocked(loadConnection).mockResolvedValue(PAIRED);
  });

  it('closes a sync that starts while a pairing change is under way', async () => {
    // The stores still name the outgoing pairing, so reading them could
    // re-open the flag the change has just closed.
    await expect(keepStashGateClosed(() => applyStashGate())).resolves.toEqual(closed);
    expect(loadBackgroundCaptureHoldAllowed).not.toHaveBeenCalled();
    expect(jest.mocked(stash.setEnabled).mock.calls).toEqual([[false, '']]);
  });

  it.each([
    ['finishes', () => Promise.resolve()],
    ['fails', () => Promise.reject(new Error('keystore unavailable'))],
  ])('reads the stores again once a pairing change %s', async (_label, work) => {
    await keepStashGateClosed(work).catch(() => undefined);

    await expect(applyStashGate()).resolves.toEqual({ allowed: true, pushed: true });
    expect(jest.mocked(stash.setEnabled).mock.calls).toEqual([[true, 'pair-1']]);
  });
});

describe('revokeCapture', () => {
  beforeEach(async () => {
    jest.resetAllMocks();
    wireSecureStore();
    await saveOtpAutoRead(true);
    jest.mocked(checkReceiveSms).mockResolvedValue(false);
    jest.mocked(loadConnection).mockResolvedValue(PAIRED);
    jest.mocked(stash.clear).mockResolvedValue(undefined);
  });

  it('turns the setting off, drops held messages and closes the flag', async () => {
    await revokeCapture();

    await expect(loadOtpAutoRead()).resolves.toBe(false);
    expect(stash.clear).toHaveBeenCalledTimes(1);
    expect(jest.mocked(stash.setEnabled).mock.calls).toEqual([[false, '']]);
  });

  it('touches nothing once the setting is off', async () => {
    // A user who never turned auto-read on, or whose repair already landed,
    // would otherwise pay a keystore write and a stash wipe on every drain.
    await saveOtpAutoRead(false);
    jest.mocked(SecureStore.setItemAsync).mockClear();

    await revokeCapture();

    expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
    expect(stash.clear).not.toHaveBeenCalled();
    expect(stash.setEnabled).not.toHaveBeenCalled();
  });

  it.each([
    ['restored', true],
    ['unreadable', null],
  ] as const)('leaves everything alone when the grant re-reads as %s', async (_state, answer) => {
    // Only an explicit refusal may rewrite the setting; a grant the user has
    // restored, or one that cannot be read, leaves it and what is held alone.
    jest.mocked(checkReceiveSms).mockResolvedValue(answer);

    await revokeCapture();

    await expect(loadOtpAutoRead()).resolves.toBe(true);
    expect(stash.clear).not.toHaveBeenCalled();
    expect(stash.setEnabled).not.toHaveBeenCalled();
  });

  it('closes the flag even when the setting could not be saved or the stash cleared', async () => {
    jest.mocked(SecureStore.setItemAsync).mockRejectedValue(new Error('disk full'));
    jest.mocked(stash.clear).mockRejectedValue(new Error('storage unavailable'));

    await revokeCapture();

    expect(jest.mocked(stash.setEnabled).mock.calls).toEqual([[false, '']]);
  });

  it('touches nothing on a build without the receiver', async () => {
    // Such a build has no auto-read setting or stash of its own to repair, so
    // a locked keystore must not send it down the repair's failure path.
    jest.mocked(SecureStore.getItemAsync).mockRejectedValue(new Error('keystore locked'));
    mockAutoReadBuild = false;
    try {
      await revokeCapture();
    } finally {
      mockAutoReadBuild = true;
    }

    expect(checkReceiveSms).not.toHaveBeenCalled();
    expect(stash.clear).not.toHaveBeenCalled();
    expect(stash.setEnabled).not.toHaveBeenCalled();
  });

  it('does not let a sync that started before it re-open the flag', async () => {
    // A switch sync that read "on" before Android withdrew the grant must not
    // land its answer after the revocation closed the flag.
    let answer: (allowed: boolean) => void = () => undefined;
    jest.mocked(loadBackgroundCaptureHoldAllowed).mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        answer = resolve;
      }),
    );

    const older = applyStashGate();
    await revokeCapture();
    answer(true);
    await older;

    expect(jest.mocked(stash.setEnabled).mock.calls).toEqual([[false, '']]);
  });

  it('closes the flag before an enable queued behind it can sync', async () => {
    // A repair that stored the setting off is still dropping held messages when
    // the user restores the grant and switches back on. Closing the flag after
    // that enable synced would leave the receiver off under a switch saying on.
    let dropped: () => void = () => undefined;
    jest.mocked(stash.clear).mockReturnValueOnce(
      new Promise<void>((resolve) => {
        dropped = resolve;
      }),
    );
    jest.mocked(loadBackgroundCaptureHoldAllowed).mockResolvedValue(true);
    const repairing = revokeCapture();
    await nextTurn();
    jest.mocked(checkReceiveSms).mockResolvedValue(true);
    const enabling = saveOtpAutoRead(true).then(() => applyStashGate());
    await nextTurn();
    dropped();
    await Promise.all([repairing, enabling]);

    await expect(loadOtpAutoRead()).resolves.toBe(true);
    expect(jest.mocked(stash.setEnabled).mock.calls).toEqual([
      [false, ''],
      [true, 'pair-1'],
    ]);
  });

  it.each([
    ['read', SecureStore.getItemAsync],
    ['written', SecureStore.setItemAsync],
  ] as const)(
    'closes the flag before a queued enable when the setting cannot be %s',
    async (_step, failing) => {
      // The repair cannot tell the setting is off, so it closes capture anyway;
      // closing after its turn would switch off an enable queued behind it.
      jest.mocked(failing).mockRejectedValueOnce(new Error('keystore locked'));
      let dropped: () => void = () => undefined;
      jest.mocked(stash.clear).mockReturnValueOnce(
        new Promise<void>((resolve) => {
          dropped = resolve;
        }),
      );
      jest.mocked(loadBackgroundCaptureHoldAllowed).mockResolvedValue(true);
      const repairing = revokeCapture();
      await nextTurn();
      jest.mocked(checkReceiveSms).mockResolvedValue(true);
      const enabling = saveOtpAutoRead(true).then(() => applyStashGate());
      await nextTurn();
      dropped();
      await Promise.all([repairing, enabling]);

      expect(jest.mocked(stash.setEnabled).mock.calls).toEqual([
        [false, ''],
        [true, 'pair-1'],
      ]);
    },
  );
});

describe('reconcileCapturePermission', () => {
  beforeEach(async () => {
    jest.resetAllMocks();
    wireSecureStore();
    await saveOtpAutoRead(true);
    jest.mocked(loadConnection).mockResolvedValue(PAIRED);
    jest.mocked(stash.clear).mockResolvedValue(undefined);
    jest.mocked(loadBackgroundCaptureHoldAllowed).mockResolvedValue(true);
  });

  it('repairs a grant Android refused and leaves the flag it closed alone', async () => {
    // A sync after the forced close would re-read the switches and the grant
    // only to reach the same answer, or, on a read that failed, the wrong one.
    jest.mocked(checkReceiveSms).mockResolvedValue(false);

    await reconcileCapturePermission();

    await expect(loadOtpAutoRead()).resolves.toBe(false);
    expect(stash.clear).toHaveBeenCalledTimes(1);
    expect(loadBackgroundCaptureHoldAllowed).not.toHaveBeenCalled();
    expect(jest.mocked(stash.setEnabled).mock.calls).toEqual([[false, '']]);
  });

  it('syncs the flag from the switches when a refused grant had nothing to repair', async () => {
    await saveOtpAutoRead(false);
    jest.mocked(checkReceiveSms).mockResolvedValue(false);
    jest.mocked(loadBackgroundCaptureHoldAllowed).mockResolvedValue(false);

    await reconcileCapturePermission();

    expect(stash.clear).not.toHaveBeenCalled();
    expect(loadBackgroundCaptureHoldAllowed).toHaveBeenCalledTimes(1);
    expect(jest.mocked(stash.setEnabled).mock.calls).toEqual([[false, '']]);
  });

  it.each([
    ['granted', true],
    ['unknown', null],
  ] as const)(
    'leaves a %s grant and the held messages alone, and syncs the flag',
    async (_state, answer) => {
      jest.mocked(checkReceiveSms).mockResolvedValue(answer);

      await reconcileCapturePermission();

      await expect(loadOtpAutoRead()).resolves.toBe(true);
      expect(stash.clear).not.toHaveBeenCalled();
      expect(jest.mocked(stash.setEnabled).mock.calls).toEqual([[true, 'pair-1']]);
    },
  );

  it('does not re-open a flag a repair closed while startup was reading the grant', async () => {
    // An SMS task can repair a refusal while startup's first grant read is
    // still out. If that repair could not store the setting off, the switches
    // still say on, and a startup sync on an unknown grant would re-open the
    // flag the repair closed from a fresher read.
    let answer: (granted: boolean | null) => void = () => undefined;
    jest
      .mocked(checkReceiveSms)
      .mockReturnValueOnce(
        new Promise<boolean | null>((resolve) => {
          answer = resolve;
        }),
      )
      .mockResolvedValue(false);
    jest.mocked(SecureStore.setItemAsync).mockRejectedValue(new Error('disk full'));
    const starting = reconcileCapturePermission();

    await expect(revokeCapture()).resolves.toBe(true);
    answer(null);
    await starting;

    await expect(loadOtpAutoRead()).resolves.toBe(true);
    expect(jest.mocked(stash.setEnabled).mock.calls).toEqual([[false, '']]);
  });

  it.each([
    ['granted', true],
    ['unknown', null],
  ] as const)(
    'keeps held messages on a %s grant when the keystore is locked',
    async (_state, answer) => {
      // Only a refused grant may reach the repair, whose failure path wipes
      // what is held on the chance the setting is still on.
      jest.mocked(checkReceiveSms).mockResolvedValue(answer);
      jest.mocked(SecureStore.getItemAsync).mockRejectedValue(new Error('keystore locked'));

      await reconcileCapturePermission();

      expect(stash.clear).not.toHaveBeenCalled();
      expect(jest.mocked(stash.setEnabled).mock.calls).toEqual([[true, 'pair-1']]);
    },
  );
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
