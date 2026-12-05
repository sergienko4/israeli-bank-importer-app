import type { StashBinding } from './otpStashSource';
import { createStashAccess } from './otpStashSource';

/**
 * The adapter between the native stash and the pure drain.
 *
 * The module is optional — it does not exist on iOS, on web, or in a build made
 * without the auto-read flag — so "absent" has to behave like "nothing is
 * held", never like an error. A throw here would surface on an ordinary poll
 * tick on every platform that has no receiver at all.
 */

const NATIVE = {
  id: 'msg-1',
  body: 'Your code is 481920',
  sender: '+972500000000',
  receivedAt: 1_700_000_000_000,
  attempted: ['req-0'],
  connectionId: 'pair-1',
};

/**
 * Builds a binding that records every call made through it.
 *
 * @param overrides - Methods to replace.
 * @returns The binding plus the recorded calls.
 */
function binding(overrides: Partial<StashBinding> = {}) {
  const consumed: string[] = [];
  const attempts: { id: string; requestId: string }[] = [];
  const enabled: { on: boolean; connectionId: string }[] = [];
  let cleared = 0;
  const base: StashBinding = {
    listStashedMessages: () => Promise.resolve([NATIVE]),
    consumeStashedMessage: (id) => {
      consumed.push(id);
      return Promise.resolve();
    },
    markStashAttempt: (id, requestId) => {
      attempts.push({ id, requestId });
      return Promise.resolve();
    },
    clearStash: () => {
      cleared += 1;
      return Promise.resolve();
    },
    setStashEnabled: (value, connectionId) => {
      enabled.push({ on: value, connectionId: connectionId ?? '' });
    },
    ...overrides,
  };
  return { binding: base, consumed, attempts, enabled, cleared: () => cleared };
}

describe('createStashAccess with a native module', () => {
  it('hands the held messages over unchanged', async () => {
    const { binding: b } = binding();

    await expect(createStashAccess(b).list()).resolves.toEqual([
      {
        id: 'msg-1',
        body: 'Your code is 481920',
        sender: '+972500000000',
        receivedAt: 1_700_000_000_000,
        attempted: ['req-0'],
        connectionId: 'pair-1',
      },
    ]);
  });

  it('forwards a consumed message by id', async () => {
    const { binding: b, consumed } = binding();

    await createStashAccess(b).consume('msg-1');
    expect(consumed).toEqual(['msg-1']);
  });

  it('forwards an attempt with the request it was made against', async () => {
    const { binding: b, attempts } = binding();

    await createStashAccess(b).markAttempt('msg-1', 'req-1');
    expect(attempts).toEqual([{ id: 'msg-1', requestId: 'req-1' }]);
  });

  it('holds nothing on a binary that cannot record the pairing, and says so', () => {
    // Such a binary would hold messages with no owner, which no drain may send.
    // The throw tells the gate the flag does not stand for the switches, so the
    // auto-read switch cannot claim a receiver that holds nothing.
    const calls: { on: boolean }[] = [];
    const { binding: b } = binding({
      setStashEnabled: (on, connectionId) => {
        if (connectionId !== undefined) throw new Error('too many arguments');
        calls.push({ on });
      },
    });

    expect(() => {
      createStashAccess(b).setEnabled(true, 'pair-1');
    }).toThrow('too many arguments');
    expect(calls).toEqual([{ on: false }]);
  });

  it('closes holding on such a binary without reporting a failure', () => {
    // Off is exactly what was asked for, so nothing went wrong.
    const calls: { on: boolean }[] = [];
    const { binding: b } = binding({
      setStashEnabled: (on, connectionId) => {
        if (connectionId !== undefined) throw new Error('too many arguments');
        calls.push({ on });
      },
    });

    createStashAccess(b).setEnabled(false, '');
    expect(calls).toEqual([{ on: false }]);
  });

  it('forwards the preference mirror both ways', () => {
    const { binding: b, enabled } = binding();
    const access = createStashAccess(b);

    access.setEnabled(true, 'pair-1');
    access.setEnabled(false, '');
    expect(enabled).toEqual([
      { on: true, connectionId: 'pair-1' },
      { on: false, connectionId: '' },
    ]);
  });

  it('forwards a clear', async () => {
    const { binding: b, cleared } = binding();

    await createStashAccess(b).clear();
    expect(cleared()).toBe(1);
  });
});

describe('createStashAccess without a native module', () => {
  it('reports nothing held rather than failing', async () => {
    await expect(createStashAccess(null).list()).resolves.toEqual([]);
  });

  it('accepts every write as a no-op', async () => {
    const access = createStashAccess(null);

    await expect(access.consume('msg-1')).resolves.toBeUndefined();
    await expect(access.markAttempt('msg-1', 'req-1')).resolves.toBeUndefined();
    await expect(access.clear()).resolves.toBeUndefined();
    expect(() => {
      access.setEnabled(true, 'pair-1');
    }).not.toThrow();
  });
});
