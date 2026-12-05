/**
 * Covers the rules the headless capture runs under, where nobody is watching:
 * which messages it acts on, and which it ignores.
 */
import * as SecureStore from 'expo-secure-store';

import { withRefreshLock } from '../auth/refreshLock';
import { checkReceiveSms } from './otpAutoReadPermission';
import { loadOtpAutoRead, saveOtpAutoRead } from './otpAutoReadStore';
import { loadBackgroundCaptureAllowed, submitWhileAllowed } from './otpBackgroundGate';
import { loadUnattendedSession } from './otpBackgroundSession';
import { autoSubmitFromMessage } from './otpBackgroundSubmit';
import { RENEWAL_GRACE_MS, TASK_BUDGET_MS } from './otpDeadline';
import { OTP_SMS_TASK_NAME, runOtpSmsTask } from './otpHeadlessTask';
import { RETRY_INTERVAL_MS, RETRY_WINDOW_MS } from './otpRetry';
import { deviceSendLedger } from './otpSendLedger';
import { drainHeldMessages } from './otpStashRunner';
import { stash } from './otpStashSource';

// The revoked-grant repair runs for real, down to the keystore, the Android
// permission API and the native stash.
jest.mock('./otpBackgroundGate', () => ({
  ...jest.requireActual<Record<string, unknown>>('./otpBackgroundGate'),
  loadBackgroundCaptureAllowed: jest.fn(),
  submitWhileAllowed: jest.fn(),
}));
jest.mock('./otpAutoReadPermission', () => ({
  checkReceiveSms: jest.fn(),
  isAutoReadBuild: () => true,
}));
jest.mock('./otpStashSource', () => ({ stash: { setEnabled: jest.fn(), clear: jest.fn() } }));
jest.mock('expo-secure-store');
jest.mock('./otpBackgroundSession', () => ({ loadUnattendedSession: jest.fn() }));
jest.mock('./otpBackgroundSubmit', () => ({ autoSubmitFromMessage: jest.fn() }));
jest.mock('./otpStashRunner', () => ({ drainHeldMessages: jest.fn() }));

const mockAllowed = jest.mocked(loadBackgroundCaptureAllowed);
const mockSubmit = jest.mocked(autoSubmitFromMessage);
const mockDrain = jest.mocked(drainHeldMessages);
const mockLoadSession = jest.mocked(loadUnattendedSession);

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

/**
 * Holds the refresh lock the way a renewal whose reply is late does.
 *
 * @returns Settles the held renewal; safe to call more than once.
 */
async function lateRenewal(): Promise<() => void> {
  let settle: () => void = () => undefined;
  void withRefreshLock((hold) => {
    hold(
      new Promise<void>((resolve) => {
        settle = resolve;
      }),
    );
    return Promise.resolve();
  });
  await Promise.resolve();
  await Promise.resolve();
  return () => {
    settle();
  };
}

describe('runOtpSmsTask', () => {
  beforeEach(async () => {
    jest.resetAllMocks();
    // Every test starts with a repair that would land: setting on, grant
    // refused. A repair run on the wrong path then shows up as a closed flag.
    wireSecureStore();
    await saveOtpAutoRead(true);
    jest.mocked(checkReceiveSms).mockResolvedValue(false);
    jest.mocked(stash.clear).mockResolvedValue(undefined);
    mockAllowed.mockResolvedValue('allowed');
    mockSubmit.mockResolvedValue('submitted');
    mockDrain.mockResolvedValue('empty');
  });

  it('looks for the request a held message answers when woken with no body', async () => {
    // The receiver wakes the app with no body when it held a message because
    // nothing was waiting for it. Ignoring that wake-up would leave the code on
    // disk until the user next opened the app, which is the whole point of it.
    await runOtpSmsTask({});
    expect(mockDrain).toHaveBeenCalledTimes(1);
    expect(mockSubmit).not.toHaveBeenCalled();
  });

  it('treats an empty body the same as none at all', async () => {
    await runOtpSmsTask({ body: '' });
    expect(mockDrain).toHaveBeenCalledTimes(1);
    expect(mockSubmit).not.toHaveBeenCalled();
  });

  it('reads nothing at all once the user has turned a switch off', async () => {
    mockAllowed.mockResolvedValue('unknown');
    await runOtpSmsTask({});
    expect(mockDrain).not.toHaveBeenCalled();
    expect(stash.setEnabled).not.toHaveBeenCalled();
  });

  it('repairs a revoked grant and sends nothing', async () => {
    // Refusing alone would leave the setting on and the receiver holding
    // messages nobody may send.
    mockAllowed.mockResolvedValue('revoked');

    await runOtpSmsTask({ body: 'Your code is 123456', connectionId: 'pair-1' });

    await expect(loadOtpAutoRead()).resolves.toBe(false);
    expect(stash.clear).toHaveBeenCalledTimes(1);
    expect(jest.mocked(stash.setEnabled).mock.calls).toEqual([[false, '']]);
    expect(mockSubmit).not.toHaveBeenCalled();
    expect(mockDrain).not.toHaveBeenCalled();
  });

  it('forwards the wake pairing to the direct submit', async () => {
    await runOtpSmsTask({ body: 'Your code is 123456', connectionId: 'pair-7' });

    expect(mockSubmit).toHaveBeenCalledWith(
      'Your code is 123456',
      expect.objectContaining({ capturedConnectionId: 'pair-7' }),
    );
  });

  it('forwards a missing wake pairing as empty, which the gate refuses', async () => {
    await runOtpSmsTask({ body: 'Your code is 123456' });

    expect(mockSubmit).toHaveBeenCalledWith(
      'Your code is 123456',
      expect.objectContaining({ capturedConnectionId: '' }),
    );
  });

  it('submits when the user has enabled both switches', async () => {
    await runOtpSmsTask({ body: 'Your code is 123456' });
    expect(mockSubmit).toHaveBeenCalledTimes(1);
    expect(stash.setEnabled).not.toHaveBeenCalled();
  });

  it('sends the code only through the submit that re-reads the switches', async () => {
    // The switches were read when the task woke, and the user can turn
    // capture off while the request it answers is being fetched.
    await runOtpSmsTask({ body: 'Your code is 123456' });
    expect(mockSubmit).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ submit: submitWhileAllowed }),
    );
  });

  it('binds the send to the one persisted ledger on the device', async () => {
    // A send missing any ledger port fails closed, so a partly wired task
    // would refuse every automatic send.
    await runOtpSmsTask({ body: 'Your code is 123456' });
    expect(mockSubmit).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        claim: deviceSendLedger.claim,
        release: deviceSendLedger.release,
        markSpent: deviceSendLedger.markSpent,
        isSpent: deviceSendLedger.isSpent,
      }),
    );
  });

  it('reads no message once the user has turned a switch off', async () => {
    // The open window is a deadline on disk that outlives the process, so one
    // opened before the user changed their mind must not still submit a code.
    mockAllowed.mockResolvedValue('unknown');
    await runOtpSmsTask({ body: 'Your code is 123456' });
    expect(mockSubmit).not.toHaveBeenCalled();
  });

  it('keeps offering the body until the request it answers is up', async () => {
    // The bank sends the code because the scraper asked it to, so the message can
    // beat the request that answers it even with a capture window already open:
    // that window is a deadline on disk written at the last poll and closed only
    // by a later one, so it can be live long after the request that opened it was
    // answered. Nothing keeps a copy on this path, so submitting once and giving
    // up would lose the code outright.
    jest.useFakeTimers();
    try {
      mockSubmit.mockResolvedValueOnce('no-pending').mockResolvedValueOnce('submitted');
      const running = runOtpSmsTask({ body: 'Your code is 123456' });
      await jest.advanceTimersByTimeAsync(RETRY_INTERVAL_MS);
      await running;
      expect(mockSubmit).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('sends the code once and stops when the importer takes it', async () => {
    // Every extra offer risks spending one of the bank's few attempts.
    await runOtpSmsTask({ body: 'Your code is 123456' });
    expect(mockSubmit).toHaveBeenCalledTimes(1);
  });

  it('does not send again when the first send may already have landed', async () => {
    // A send that threw was already on its way, so the importer may have taken
    // the code. Offering it again is how a bank's handful of attempts get spent.
    mockSubmit.mockResolvedValue('unknown');
    await runOtpSmsTask({ body: 'Your code is 123456' });
    expect(mockSubmit).toHaveBeenCalledTimes(1);
  });

  it('drains messages held before this one', async () => {
    // This message may not be the one that answers the request. An earlier code
    // held before anything asked for it would otherwise wait for a poll, and
    // there is no poll when the app is not running.
    await runOtpSmsTask({ body: 'Your code is 123456' });
    expect(mockDrain).toHaveBeenCalledTimes(1);
  });

  it('stays quiet when reading the switches fails', async () => {
    // An unreadable preference is not permission, and letting the failure out
    // would reject the whole task and skip the drain below it.
    mockAllowed.mockRejectedValue(new Error('keystore locked'));
    await expect(runOtpSmsTask({ body: 'Your code is 123456' })).resolves.toBeUndefined();
    expect(mockSubmit).not.toHaveBeenCalled();
    expect(mockDrain).not.toHaveBeenCalled();
    expect(stash.setEnabled).not.toHaveBeenCalled();
  });

  it('leaves held messages alone once a switch is off', async () => {
    mockAllowed.mockResolvedValue('unknown');
    await runOtpSmsTask({ body: 'Your code is 123456' });
    expect(mockDrain).not.toHaveBeenCalled();
  });

  it('gives the drain only what is left of its own budget', async () => {
    // The wake lock lasts as long as this task does, so a drain still writing
    // after it returns is writing on borrowed time. A code the importer may
    // have taken, left unrecorded because the process died mid-write, is a code
    // the next wake-up offers all over again.
    jest.useFakeTimers();
    try {
      mockSubmit.mockResolvedValue('no-pending');
      const running = runOtpSmsTask({ body: 'Your code is 123456' });
      await jest.advanceTimersByTimeAsync(RETRY_WINDOW_MS);
      await running;

      expect(mockDrain).toHaveBeenCalledTimes(1);
      const [left] = mockDrain.mock.calls[0];
      expect(left()).toBeLessThanOrEqual(TASK_BUDGET_MS - RETRY_WINDOW_MS);
      expect(left()).toBeGreaterThan(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('gives every session it loads what is left of its own budget', async () => {
    // A renewal started with no time left to keep it can outlive the task, and
    // a process stopped mid-rotation leaves storage naming a spent token.
    mockSubmit.mockImplementation(async (_body, ports) => {
      await ports.loadSession();
      return 'submitted';
    });
    await runOtpSmsTask({ body: 'Your code is 123456' });

    expect(mockLoadSession).toHaveBeenCalledTimes(1);
    const [left] = mockLoadSession.mock.calls[0] as unknown as [() => number];
    expect(left()).toBeLessThanOrEqual(TASK_BUDGET_MS);
    expect(left()).toBeGreaterThan(0);
  });

  it('does not return while a renewal is still being kept', async () => {
    // Returning stops the foreground service, and a process frozen or killed
    // before the late reply is saved loses the only live refresh token.
    jest.useFakeTimers();
    let settle: () => void = () => undefined;
    try {
      settle = await lateRenewal();
      const done = jest.fn();
      const running = runOtpSmsTask({}).then(done);
      await jest.advanceTimersByTimeAsync(TASK_BUDGET_MS);
      expect(done).not.toHaveBeenCalled();
      settle();
      await running;
      expect(done).toHaveBeenCalledTimes(1);
    } finally {
      settle();
      jest.useRealTimers();
    }
  });

  it('stops waiting for a renewal once its grace runs out', async () => {
    jest.useFakeTimers();
    let settle: () => void = () => undefined;
    try {
      settle = await lateRenewal();
      const running = runOtpSmsTask({});
      await jest.advanceTimersByTimeAsync(RENEWAL_GRACE_MS);
      await expect(running).resolves.toBeUndefined();
    } finally {
      settle();
      jest.useRealTimers();
    }
  });

  it('returns when its budget runs out rather than waiting for a hung importer', async () => {
    // The importer calls have no deadline of their own — React Native's HTTP
    // client has no read timeout — so a server that accepts the connection and
    // then says nothing would hold the device awake until Android killed the
    // task mid-request, and a killed task releases its wake lock the hard way.
    jest.useFakeTimers();
    try {
      mockDrain.mockReturnValue(new Promise(() => undefined));
      const running = runOtpSmsTask({});
      await jest.advanceTimersByTimeAsync(TASK_BUDGET_MS);
      await expect(running).resolves.toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('OTP_SMS_TASK_NAME', () => {
  it('matches the name the native service starts', () => {
    // Changing this without changing OtpSmsAutoReadService.kt strands the task.
    expect(OTP_SMS_TASK_NAME).toBe('OtpSmsAutoRead');
  });
});
