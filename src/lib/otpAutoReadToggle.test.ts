import type { AutoReadStatePorts, AutoReadTogglePorts } from './otpAutoReadToggle';
import { resolveAutoRead, setAutoReadEnabled, settledSwitchState } from './otpAutoReadToggle';

/**
 * Turning auto-read on is the moment the app asks for a permission that lets it
 * see every incoming message. The rule pinned here is that the stored setting
 * may never claim more than the permission actually allows: a denied request
 * has to leave the setting off, or the user is told a feature is on while it
 * silently does nothing.
 */

/**
 * Builds ports that record what was persisted.
 *
 * @param overrides - Ports to replace.
 * @returns The ports plus the recorded writes.
 */
function ports(overrides: Partial<AutoReadTogglePorts> = {}) {
  const written: boolean[] = [];
  const base: AutoReadTogglePorts = {
    request: () => Promise.resolve('granted' as const),
    persist: (enabled: boolean) => {
      written.push(enabled);
      return Promise.resolve();
    },
    ...overrides,
  };
  return { ports: base, written };
}

describe('setAutoReadEnabled', () => {
  it('stores the setting once the permission is granted', async () => {
    const { ports: p, written } = ports();

    await expect(setAutoReadEnabled(true, p)).resolves.toBe('enabled');
    expect(written).toEqual([true]);
  });

  it('leaves the setting off when the permission is refused', async () => {
    const { ports: p, written } = ports({ request: () => Promise.resolve('denied') });

    await expect(setAutoReadEnabled(true, p)).resolves.toBe('denied');
    expect(written).toEqual([false]);
  });

  it('leaves the setting off when the permission is permanently blocked', async () => {
    const { ports: p, written } = ports({ request: () => Promise.resolve('blocked') });

    await expect(setAutoReadEnabled(true, p)).resolves.toBe('blocked');
    expect(written).toEqual([false]);
  });

  it('turns off without asking for anything', async () => {
    let asked = false;
    const { ports: p, written } = ports({
      request: () => {
        asked = true;
        return Promise.resolve('granted');
      },
    });

    await expect(setAutoReadEnabled(false, p)).resolves.toBe('disabled');
    expect(written).toEqual([false]);
    expect(asked).toBe(false);
  });

  it('reports a failed write rather than assuming it landed', async () => {
    const { ports: p } = ports({ persist: () => Promise.reject(new Error('keystore locked')) });

    await expect(setAutoReadEnabled(true, p)).resolves.toBe('failed');
  });
});

/**
 * Builds the ports the first read of the switch needs.
 *
 * @param overrides - Ports to replace.
 * @returns The ports plus the recorded repairs and gate calls.
 */
function statePorts(overrides: Partial<AutoReadStatePorts> = {}) {
  let revoked = 0;
  let gated = 0;
  const base: AutoReadStatePorts = {
    stored: () => Promise.resolve(true),
    granted: () => Promise.resolve(true),
    revoke: () => {
      revoked += 1;
      return Promise.resolve(true);
    },
    applyGate: () => {
      gated += 1;
      return Promise.resolve({ pushed: true });
    },
    ...overrides,
  };
  return { ports: base, revokes: () => revoked, gates: () => gated };
}

describe('settledSwitchState', () => {
  it('follows a transition that reached the device', () => {
    expect(settledSwitchState('enabled', false)).toBe(true);
    expect(settledSwitchState('disabled', true)).toBe(false);
  });

  it('shows off when the permission was refused', () => {
    // Both of these store false before returning, so the device really is off.
    expect(settledSwitchState('denied', true)).toBe(false);
    expect(settledSwitchState('blocked', true)).toBe(false);
  });

  // Turning off is the dangerous direction: the write threw, so the setting is
  // still on and the receiver is still reading. A switch that moved to off here
  // would tell the user reading had stopped while it had not.
  it('leaves the switch alone when nothing was written', () => {
    expect(settledSwitchState('failed', true)).toBe(true);
    expect(settledSwitchState('failed', false)).toBe(false);
  });
});

describe('resolveAutoRead', () => {
  // Not a no-op: either preference read failing makes the gate compute false
  // and switch capture off while both stored values still say on. Nothing else
  // ever puts it back, so without this the switch reads on over a dead receiver.
  it('pushes the stored setting back down when it and the permission agree', async () => {
    const { ports: p, revokes, gates } = statePorts();

    await expect(resolveAutoRead(p)).resolves.toBe(true);
    expect(revokes()).toBe(0);
    expect(gates()).toBe(1);
  });

  // Nothing was reconciled, so nothing can be claimed. Showing on here would be
  // the exact failure the gate push exists to prevent: a switch that promises
  // codes are handled while the receiver may be off.
  it('shows off when that push fails', async () => {
    const { ports: p } = statePorts({ applyGate: () => Promise.reject(new Error('no context')) });

    await expect(resolveAutoRead(p)).resolves.toBe(false);
  });

  // The gate swallows a failed native write and resolves rather than rejecting,
  // so the answer above is unreachable through the real port. This is the shape
  // the device actually reports: the flag was never written, and a switch that
  // read on here would promise a receiver that is not listening.
  it('shows off when the flag was never written', async () => {
    const { ports: p } = statePorts({ applyGate: () => Promise.resolve({ pushed: false }) });

    await expect(resolveAutoRead(p)).resolves.toBe(false);
  });

  it('shows off rather than throwing when a port cannot be read', async () => {
    const {
      ports: p,
      revokes,
      gates,
    } = statePorts({
      stored: () => Promise.reject(new Error('keystore locked')),
    });

    await expect(resolveAutoRead(p)).resolves.toBe(false);
    expect(revokes()).toBe(0);
    expect(gates()).toBe(0);
  });

  // The permission check answers false both for "revoked" and for "could not
  // ask", and the repair below wipes every held message. Acting on the second
  // would throw away an opt-in the user never withdrew.
  it('changes nothing when the permission could not be determined', async () => {
    const { ports: p, revokes, gates } = statePorts({ granted: () => Promise.resolve(null) });

    await expect(resolveAutoRead(p)).resolves.toBe(false);
    expect(revokes()).toBe(0);
    expect(gates()).toBe(0);
  });

  it('shows off when the setting is off, without touching anything', async () => {
    const { ports: p, revokes, gates } = statePorts({ stored: () => Promise.resolve(false) });

    await expect(resolveAutoRead(p)).resolves.toBe(false);
    expect(revokes()).toBe(0);
    expect(gates()).toBe(0);
  });

  // Android tells the app nothing when a grant is taken away in Settings, so
  // this is the only moment the stored setting can be caught claiming more than
  // the permission allows. The refusal read here can already be stale, so the
  // shared repair re-reads it inside the switch turn, and owns the close.
  it('hands a permission revoked behind its back to the shared repair', async () => {
    const { ports: p, revokes, gates } = statePorts({ granted: () => Promise.resolve(false) });

    await expect(resolveAutoRead(p)).resolves.toBe(false);
    expect(revokes()).toBe(1);
    expect(gates()).toBe(0);
  });

  // A setting that cannot be read reads as off, so a refusal cannot wait on it.
  // The shared repair reads the setting inside the switch turn; reading it
  // here first would only add a keystore read the answer does not depend on.
  it('hands a refusal to the shared repair before it reads the setting', async () => {
    const stored = jest.fn<Promise<boolean>, []>().mockResolvedValue(false);
    const {
      ports: p,
      revokes,
      gates,
    } = statePorts({
      stored,
      granted: () => Promise.resolve(false),
    });

    await expect(resolveAutoRead(p)).resolves.toBe(false);
    expect(revokes()).toBe(1);
    expect(gates()).toBe(0);
    expect(stored).not.toHaveBeenCalled();
  });

  // The refusal read here can be stale by the time the repair re-reads it in
  // the switch turn. A repair that leaves the setting on found the grant back,
  // and showing off over it would hide a receiver that is still listening.
  it('follows the device when the repair finds the grant back', async () => {
    const granted = jest
      .fn<Promise<boolean | null>, []>()
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true);
    const { ports: p, gates } = statePorts({
      granted,
      revoke: () => Promise.resolve(false),
    });

    await expect(resolveAutoRead(p)).resolves.toBe(true);
    expect(gates()).toBe(1);
  });

  it('shows off when the repair finds the grant back but the setting off', async () => {
    const granted = jest
      .fn<Promise<boolean | null>, []>()
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true);
    const { ports: p, gates } = statePorts({
      stored: () => Promise.resolve(false),
      granted,
      revoke: () => Promise.resolve(false),
    });

    await expect(resolveAutoRead(p)).resolves.toBe(false);
    expect(gates()).toBe(0);
  });

  // Every user who never turned auto-read on lands here on each mount: the
  // repair finds the setting off and the grant is still refused. The setting
  // has nothing left to decide, so it is not read.
  it('shows off, and repairs once, when the grant is refused again', async () => {
    let repairs = 0;
    const stored = jest.fn<Promise<boolean>, []>().mockResolvedValue(false);
    const { ports: p, gates } = statePorts({
      stored,
      granted: () => Promise.resolve(false),
      revoke: () => {
        repairs += 1;
        return Promise.resolve(false);
      },
    });

    await expect(resolveAutoRead(p)).resolves.toBe(false);
    expect(repairs).toBe(1);
    expect(gates()).toBe(0);
    expect(stored).not.toHaveBeenCalled();
  });

  it('still shows off when the repair cannot run', async () => {
    const { ports: p, gates } = statePorts({
      granted: () => Promise.resolve(false),
      revoke: () => Promise.reject(new Error('keystore locked')),
    });

    await expect(resolveAutoRead(p)).resolves.toBe(false);
    expect(gates()).toBe(0);
  });
});
