import type { Session } from '../api/importerClient';
import { connectionRenewal } from './connectionRenewal';
import type { Connection } from './connectionStore';

const pairing: Connection = {
  connectionId: 'pair-b',
  baseUrl: 'https://b.example',
  accessToken: 'b-access',
  refreshToken: 'b-refresh',
  expiresAt: 0,
};
const own: Session = { baseUrl: 'https://b.example', token: 'b-old', connectionId: 'pair-b' };
const renewed: Session = { ...own, token: 'b-new' };
const earlier: Session = { baseUrl: 'https://a.example', token: 'a-old', connectionId: 'pair-a' };
const fresh: Connection = { ...pairing, expiresAt: Date.now() + 3_600_000 };

describe('connectionRenewal', () => {
  it('renews an expiring connection for its own request', async () => {
    const reauthenticate = jest.fn(async () => renewed);
    const { guard } = connectionRenewal(pairing, reauthenticate);

    await expect(guard(own)).resolves.toBe(renewed);
    expect(reauthenticate).toHaveBeenCalledTimes(1);
  });

  it('keeps a request whose connection is not expiring', async () => {
    const reauthenticate = jest.fn(async () => renewed);
    const { guard } = connectionRenewal(fresh, reauthenticate);

    await expect(guard(own)).resolves.toBe(own);
    expect(reauthenticate).not.toHaveBeenCalled();
  });

  it('does not renew the connection for an earlier pairing’s request', async () => {
    const reauthenticate = jest.fn(async () => renewed);
    const { guard, reauth } = connectionRenewal(pairing, reauthenticate);

    await expect(guard(earlier)).resolves.toBe(earlier);
    await expect(reauth(earlier)).resolves.toBeNull();
    expect(reauthenticate).not.toHaveBeenCalled();
  });

  it('re-authenticates the connection for its own refused request', async () => {
    const reauthenticate = jest.fn(async () => renewed);
    const { reauth } = connectionRenewal(fresh, reauthenticate);

    await expect(reauth(own)).resolves.toBe(renewed);
  });

  it('renews nothing while signed out', async () => {
    const reauthenticate = jest.fn(async () => renewed);
    const { guard, reauth } = connectionRenewal(null, reauthenticate);

    await expect(guard(own)).resolves.toBe(own);
    await expect(reauth(own)).resolves.toBeNull();
    expect(reauthenticate).not.toHaveBeenCalled();
  });
});
