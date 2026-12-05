import {
  getConfig,
  getStatus,
  removeBank,
  saveConfig,
  type Session,
  setReauthHandler,
  setSessionGuard,
} from './importerClient';

const session: Session = { baseUrl: 'https://host:8080', token: 'old' };
const realFetch = globalThis.fetch;
let authHeaders: (string | undefined)[] = [];

/**
 * Builds a minimal fake fetch Response for tests.
 * @param status - HTTP status code.
 * @param body - JSON body the response resolves to.
 * @returns A Response-shaped stub.
 */
function fakeResponse(status: number, body: unknown): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
}

/**
 * Reads the Authorization header from a fetch init.
 * @param init - The fetch init.
 * @returns The authorization header value, if any.
 */
function authOf(init?: RequestInit): string | undefined {
  return (init?.headers as Record<string, string> | undefined)?.authorization;
}

afterEach(() => {
  globalThis.fetch = realFetch;
  setReauthHandler(null);
  setSessionGuard(null);
});

describe('silent re-auth on 401', () => {
  beforeEach(() => {
    authHeaders = [];
  });

  it('re-authenticates and retries once with the fresh token', async () => {
    let call = 0;
    globalThis.fetch = jest.fn((_url: string, init?: RequestInit) => {
      call += 1;
      authHeaders.push(authOf(init));
      return Promise.resolve(call === 1 ? fakeResponse(401, {}) : fakeResponse(200, { ok: true }));
    }) as unknown as typeof fetch;
    setReauthHandler(async () => ({ baseUrl: 'https://host:8080', token: 'fresh' }));

    await expect(getConfig(session)).resolves.toEqual({ ok: true });
    expect(authHeaders).toEqual(['Bearer old', 'Bearer fresh']);
  });

  it('propagates the 401 when no reauth handler is set', async () => {
    globalThis.fetch = jest.fn(() => Promise.resolve(fakeResponse(401, {})));
    setReauthHandler(null);
    await expect(getConfig(session)).rejects.toThrow('session has ended');
  });

  it('propagates the 401 when reauth returns null', async () => {
    globalThis.fetch = jest.fn(() => Promise.resolve(fakeResponse(401, {})));
    setReauthHandler(async () => null);
    await expect(getConfig(session)).rejects.toThrow('session has ended');
  });

  it('returns the 401 when the re-auth handler rejects', async () => {
    globalThis.fetch = jest.fn(() => Promise.resolve(fakeResponse(401, {})));
    setReauthHandler(() => Promise.reject(new Error('biometric failed')));

    await expect(getConfig(session)).rejects.toThrow('session has ended');
  });

  it('returns the 401 when the re-auth handler throws synchronously', async () => {
    globalThis.fetch = jest.fn(() => Promise.resolve(fakeResponse(401, {})));
    setReauthHandler(() => {
      throw new Error('biometric unavailable');
    });

    await expect(getConfig(session)).rejects.toThrow('session has ended');
  });

  it('retries at most once', async () => {
    let call = 0;
    globalThis.fetch = jest.fn(() => {
      call += 1;
      return Promise.resolve(fakeResponse(401, {}));
    });
    setReauthHandler(async () => ({ baseUrl: 'https://host:8080', token: 'fresh' }));

    await expect(getConfig(session)).rejects.toThrow('session has ended');
    expect(call).toBe(2);
  });
});

describe('the pre-flight session guard', () => {
  beforeEach(() => {
    authHeaders = [];
  });

  it('renews an expiring token before the request, not after a 401', async () => {
    globalThis.fetch = jest.fn((_url: string, init?: RequestInit) => {
      authHeaders.push(authOf(init));
      return Promise.resolve(fakeResponse(200, { ok: true }));
    }) as unknown as typeof fetch;
    setSessionGuard(async () => ({ baseUrl: 'https://host:8080', token: 'renewed' }));

    await expect(getConfig(session)).resolves.toEqual({ ok: true });
    expect(authHeaders).toEqual(['Bearer renewed']);
  });

  it('leaves a healthy session untouched', async () => {
    globalThis.fetch = jest.fn((_url: string, init?: RequestInit) => {
      authHeaders.push(authOf(init));
      return Promise.resolve(fakeResponse(200, { ok: true }));
    }) as unknown as typeof fetch;
    setSessionGuard(async (active) => active);

    await getConfig(session);
    expect(authHeaders).toEqual(['Bearer old']);
  });

  it('still falls back to re-auth when the renewed token is already dead', async () => {
    let call = 0;
    globalThis.fetch = jest.fn((_url: string, init?: RequestInit) => {
      call += 1;
      authHeaders.push(authOf(init));
      return Promise.resolve(call === 1 ? fakeResponse(401, {}) : fakeResponse(200, { ok: true }));
    }) as unknown as typeof fetch;
    setSessionGuard(async () => ({ baseUrl: 'https://host:8080', token: 'renewed' }));
    setReauthHandler(async () => ({ baseUrl: 'https://host:8080', token: 'fresh' }));

    await expect(getConfig(session)).resolves.toEqual({ ok: true });
    expect(authHeaders).toEqual(['Bearer renewed', 'Bearer fresh']);
  });
});

describe('concurrent requests that all expire at once', () => {
  it('re-authenticates once for three simultaneous 401s', async () => {
    const seen: string[] = [];
    globalThis.fetch = jest.fn((_url: string, init?: RequestInit) => {
      const header = authOf(init) ?? '';
      seen.push(header);
      return Promise.resolve(
        header === 'Bearer old' ? fakeResponse(401, {}) : fakeResponse(200, { runs: [] }),
      );
    }) as unknown as typeof fetch;

    let reauths = 0;
    setReauthHandler(async () => {
      reauths += 1;
      await Promise.resolve();
      return { baseUrl: 'https://host:8080', token: 'fresh' };
    });

    await Promise.all([getStatus(session), getStatus(session), getStatus(session)]);
    expect(reauths).toBe(1);
    expect(seen.filter((header) => header === 'Bearer fresh')).toHaveLength(3);
  });
});

describe('a replacement session from another origin', () => {
  beforeEach(() => {
    authHeaders = [];
  });

  it('sends the request to the original origin when the guard moved', async () => {
    const urls: string[] = [];
    globalThis.fetch = jest.fn((url: string, init?: RequestInit) => {
      urls.push(String(url));
      authHeaders.push(authOf(init));
      return Promise.resolve(fakeResponse(200, { ok: true }));
    }) as unknown as typeof fetch;
    setSessionGuard(async () => ({ baseUrl: 'https://other:8080', token: 'other' }));

    await expect(getConfig(session)).resolves.toEqual({ ok: true });

    expect(urls).toEqual(['https://host:8080/api/config']);
    expect(authHeaders).toEqual(['Bearer old']);
  });

  it('does not spend a re-auth when the guard already moved', async () => {
    const reauth = jest.fn();
    setSessionGuard(async () => ({ baseUrl: 'https://other:8080', token: 'other' }));
    setReauthHandler(reauth);
    globalThis.fetch = jest.fn(() => Promise.resolve(fakeResponse(401, {})));

    await expect(getConfig(session)).rejects.toThrow('session has ended');
    expect(reauth).not.toHaveBeenCalled();
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('does not retry a second origin after a 401', async () => {
    let calls = 0;
    globalThis.fetch = jest.fn(() => {
      calls += 1;
      return Promise.resolve(fakeResponse(401, {}));
    });
    setReauthHandler(async () => ({ baseUrl: 'https://other:8080', token: 'fresh' }));

    await expect(getConfig(session)).rejects.toThrow('session has ended');
    expect(calls).toBe(1);
  });

  it('does not retry a different pairing at the same address', async () => {
    const paired: Session = { ...session, connectionId: 'pair-1' };
    let calls = 0;
    globalThis.fetch = jest.fn(() => {
      calls += 1;
      return Promise.resolve(fakeResponse(401, {}));
    });
    setReauthHandler(async () => ({ ...paired, connectionId: 'pair-2' }));

    await expect(getConfig(paired)).rejects.toThrow('session has ended');
    expect(calls).toBe(1);
  });

  it('retries with a renewal that keeps the pairing', async () => {
    const paired: Session = { ...session, connectionId: 'pair-1' };
    globalThis.fetch = jest.fn((_url: string, init?: RequestInit) => {
      authHeaders.push(authOf(init));
      return Promise.resolve(fakeResponse(authHeaders.length === 1 ? 401 : 200, { ok: true }));
    }) as unknown as typeof fetch;
    setReauthHandler(async () => ({ ...paired, token: 'fresh' }));

    await expect(getConfig(paired)).resolves.toEqual({ ok: true });
    expect(authHeaders).toEqual(['Bearer old', 'Bearer fresh']);
  });

  it('retries with a renewal whose address differs only in form', async () => {
    globalThis.fetch = jest.fn((_url: string, init?: RequestInit) => {
      authHeaders.push(authOf(init));
      return Promise.resolve(fakeResponse(authHeaders.length === 1 ? 401 : 200, { ok: true }));
    }) as unknown as typeof fetch;
    setReauthHandler(async () => ({ baseUrl: 'HTTPS://host:8080/', token: 'fresh' }));

    await expect(getConfig(session)).resolves.toEqual({ ok: true });
    expect(authHeaders).toEqual(['Bearer old', 'Bearer fresh']);
  });

  it.each([
    ['a pairing id the original lacks', session, { ...session, connectionId: 'pair-2' }],
    [
      'no pairing id for a paired original',
      { ...session, connectionId: 'pair-1' },
      { baseUrl: session.baseUrl, token: 'fresh' },
    ],
  ])('does not retry a renewal with %s', async (_label, original: Session, renewed: Session) => {
    globalThis.fetch = jest.fn(() => Promise.resolve(fakeResponse(401, {})));
    setReauthHandler(async () => renewed);

    await expect(getConfig(original)).rejects.toThrow('session has ended');
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('keeps the original origin when the guard names a plain-HTTP address', async () => {
    const urls: string[] = [];
    globalThis.fetch = jest.fn((url: string) => {
      urls.push(String(url));
      return Promise.resolve(fakeResponse(200, { ok: true }));
    }) as unknown as typeof fetch;
    setSessionGuard(async () => ({ baseUrl: 'http://host:8080', token: 'other' }));

    await expect(getConfig(session)).resolves.toEqual({ ok: true });
    expect(urls).toEqual(['https://host:8080/api/config']);
  });

  it('tells the re-auth handler which session was refused', async () => {
    const reauth = jest.fn(async () => null);
    globalThis.fetch = jest.fn(() => Promise.resolve(fakeResponse(401, {})));
    setReauthHandler(reauth);

    await expect(getConfig(session)).rejects.toThrow('session has ended');
    expect(reauth).toHaveBeenCalledWith(session);
  });

  it('tells the re-auth handler the renewed bearer the guard sent', async () => {
    const guarded: Session = { ...session, token: 'guarded' };
    const reauth = jest.fn(async () => null);
    globalThis.fetch = jest.fn(() => Promise.resolve(fakeResponse(401, {})));
    setSessionGuard(async () => guarded);
    setReauthHandler(reauth);

    await expect(getConfig(session)).rejects.toThrow('session has ended');
    expect(reauth).toHaveBeenCalledWith(guarded);
  });

  it.each<[string, Session, Session]>([
    [
      'a re-pair to the same importer',
      { baseUrl: 'https://a:8080', token: 'a-old', connectionId: 'pair-a' },
      { baseUrl: 'https://a:8080', token: 'b-old', connectionId: 'pair-b' },
    ],
    [
      'older pairings on two importers',
      { baseUrl: 'https://a:8080', token: 'a-old' },
      { baseUrl: 'https://b:8080', token: 'b-old' },
    ],
  ])('renews the current pairing on its own after %s', async (_label, earlier, current) => {
    // An earlier pairing's request can still be in flight after a re-pair. Its
    // 401 must not hand the current pairing's 401 the earlier one's answer.
    globalThis.fetch = jest.fn((_url: string, init?: RequestInit) =>
      Promise.resolve(
        authOf(init) === 'Bearer b-fresh' ? fakeResponse(200, { ok: true }) : fakeResponse(401, {}),
      ),
    ) as unknown as typeof fetch;
    let declineEarlier: () => void = () => undefined;
    setReauthHandler((refused) =>
      refused.token === 'a-old'
        ? new Promise((resolve) => {
            declineEarlier = () => {
              resolve(null);
            };
          })
        : Promise.resolve({ ...current, token: 'b-fresh' }),
    );

    const requests = Promise.allSettled([getConfig(earlier), getConfig(current)]);
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    declineEarlier();

    const [first, second] = await requests;
    expect(first.status).toBe('rejected');
    expect(second).toEqual({ status: 'fulfilled', value: { ok: true } });
  });

  it('keeps a queued save on the original origin', async () => {
    const urls: string[] = [];
    globalThis.fetch = jest.fn((url: string, init?: RequestInit) => {
      urls.push(String(url));
      authHeaders.push(authOf(init));
      return Promise.resolve(fakeResponse(200, { ok: true }));
    }) as unknown as typeof fetch;
    setSessionGuard(async () => ({ baseUrl: 'https://other:8080', token: 'other' }));

    await saveConfig(session, { banks: [] });
    await removeBank(session, 'onezero');

    expect(urls).toEqual(['https://host:8080/api/config', 'https://host:8080/api/banks/onezero']);
    expect(authHeaders).toEqual(['Bearer old', 'Bearer old']);
  });
});

describe('a re-auth handler replaced while an attempt is under way', () => {
  // The auth layer installs a new handler whenever the connection on screen
  // changes. A sign-in or Disconnect that failed to write keeps the pairing at
  // the same address and id, so only the handler tells the attempts apart.
  const fresh: Session = { ...session, token: 'fresh' };

  beforeEach(() => {
    globalThis.fetch = jest.fn((_url: string, init?: RequestInit) =>
      Promise.resolve(
        authOf(init) === 'Bearer fresh' ? fakeResponse(200, { ok: true }) : fakeResponse(401, {}),
      ),
    ) as unknown as typeof fetch;
  });

  /**
   * A handler whose answer the test gives later.
   * @returns The handler, how often it ran, and a way to answer it.
   */
  function heldHandler(): {
    handler: (refused: Session) => Promise<Session | null>;
    calls: () => number;
    answer: (renewed: Session | null) => void;
  } {
    const answers: ((renewed: Session | null) => void)[] = [];
    return {
      handler: () =>
        new Promise((resolve) => {
          answers.push(resolve);
        }),
      calls: () => answers.length,
      answer: (renewed) => {
        for (const resolve of answers) resolve(renewed);
      },
    };
  }

  /** Lets every queued request reach its re-auth. */
  async function drain(): Promise<void> {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }

  it('renews under the handler now installed, not the attempt it replaced', async () => {
    const earlier = heldHandler();
    setReauthHandler(earlier.handler);
    const before = getConfig(session).catch((error: unknown) => error);
    await drain();
    const current = jest.fn(() => Promise.resolve(fresh));
    setReauthHandler(current);

    const after = getConfig(session);
    await drain();
    earlier.answer(null);

    await expect(after).resolves.toEqual({ ok: true });
    expect(current).toHaveBeenCalledTimes(1);
    await expect(before).resolves.toBeInstanceOf(Error);
  });

  it('keeps sharing the current attempt after the replaced one settles', async () => {
    const earlier = heldHandler();
    setReauthHandler(earlier.handler);
    const before = getConfig(session).catch((error: unknown) => error);
    await drain();
    const current = heldHandler();
    setReauthHandler(current.handler);
    const first = getConfig(session);
    await drain();

    earlier.answer(null);
    await before;
    const second = getConfig(session);
    await drain();
    current.answer(fresh);

    await expect(Promise.all([first, second])).resolves.toEqual([{ ok: true }, { ok: true }]);
    expect(current.calls()).toBe(1);
  });
});
