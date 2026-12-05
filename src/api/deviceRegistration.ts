/**
 * Releases a push registration without touching the session guard.
 *
 * This is the sign-out path. The guard can refresh an expiring token, which
 * may show a biometric prompt after the user has already chosen to leave, and
 * a 401 recovery can re-enter the sign-out path. The captured bearer and a
 * bounded request are all that is needed.
 */
import { normalizeBaseUrl } from './importerClient';
import type { SaveResult } from './manifest';
import { readJsonOrEmpty } from './responseBody';
import { timedFetch } from './timedFetch';

/**
 * Unregisters this device's Expo push token without the session guard or a
 * 401 re-authentication.
 *
 * @param session - The old pairing, captured before local state is removed.
 * @param token - The Expo push token to release.
 * @returns Success or a failure carrying the importer's status.
 */
export function unregisterDeviceUnattended(
  session: { readonly baseUrl: string; readonly token: string },
  token: string,
): Promise<SaveResult> {
  const url = `${normalizeBaseUrl(session.baseUrl)}/api/devices`;
  return timedFetch(
    url,
    {
      method: 'DELETE',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${session.token}`,
      },
      body: JSON.stringify({ token }),
    },
    async (res) => {
      if (res.ok) return { ok: true };
      const body = await readJsonOrEmpty(res);
      return {
        ok: false,
        error: body.error ?? `Could not unregister this device (${String(res.status)}).`,
        status: res.status,
      };
    },
  );
}
