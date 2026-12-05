/**
 * Persists whether the user has opted in to reading one-time codes out of
 * incoming SMS automatically.
 *
 * This is the strongest of the three gates the user actually controls — the
 * build flag is fixed when the APK is made, and the Android grant is answered
 * once — so this boolean is what they will come back to when they change their
 * mind. It lives on the device only, for the same reason as the auto-submit
 * preference beside it: how a code reaches the field is a property of this
 * phone, not of the account.
 *
 * Every read failure resolves to off. Failing closed means a broken keystore
 * downgrades the user to the consent prompt rather than silently leaving an
 * SMS-reading path enabled with no way to see that it is on.
 */
import * as SecureStore from 'expo-secure-store';

import { writeSwitch } from './otpCaptureSwitch';

const AUTO_READ_KEY = 'otp.autoRead.v1';

/** The only stored value that enables auto-read; anything else reads as off. */
const ENABLED = 'true';

/** The stored value written when the user turns auto-read off. */
const DISABLED = 'false';

/**
 * Reads whether auto-read is enabled on this device.
 *
 * Defaults to off, and stays off for an absent, corrupt, or unreadable entry.
 * @returns True only when the user has explicitly enabled auto-read.
 */
export async function loadOtpAutoRead(): Promise<boolean> {
  try {
    return (await SecureStore.getItemAsync(AUTO_READ_KEY)) === ENABLED;
  } catch {
    // A locked or corrupt keystore must not leave an SMS-reading path enabled.
    return false;
  }
}

/**
 * Stores the user's auto-read choice on this device.
 *
 * Write failures propagate deliberately, so the caller can tell the user the
 * choice did not stick rather than showing a switch that lies.
 *
 * Stored in turn with background capture, so no renewal or send that read the
 * value being replaced can still start once this returns.
 * @param enabled - True to read codes from incoming messages automatically.
 * @throws When the secure store cannot be written.
 */
export async function saveOtpAutoRead(enabled: boolean): Promise<void> {
  await writeSwitch(() => SecureStore.setItemAsync(AUTO_READ_KEY, enabled ? ENABLED : DISABLED));
}

/**
 * What a withdrawal of the auto-read setting did.
 *
 * `kept` left the setting alone. `stored` stored it off and closed capture.
 * `unsaved` closed capture but could not store it off, so the setting may still
 * say on and anything that reads it may open capture again.
 */
export type AutoReadWithdrawal = 'kept' | 'stored' | 'unsaved';

/**
 * Stores auto-read off because Android withdrew the SMS grant behind it.
 *
 * Unlike a save, this decides inside the switch turn. The stored value and the
 * grant are both re-read there, so a user who restored the grant and turned
 * auto-read back on while this waited is not overruled by a stale refusal, and
 * a setting that is already off is not rewritten on every drain.
 *
 * @param stillRevoked - Re-reads whether the grant is still withdrawn.
 * @param close - Shuts capture down once the setting is stored off, or once the
 *   store fails and it cannot tell. It runs in the same turn, so a switch the
 *   user turns back on behind it syncs after the close instead of being
 *   overtaken by it. It must not take the turn itself.
 * @returns True when it closed capture.
 * @throws Only what `close` throws.
 */
export async function revokeOtpAutoRead(
  stillRevoked: () => Promise<boolean>,
  close: () => Promise<void>,
): Promise<boolean> {
  return (await withdrawOtpAutoRead(stillRevoked, close)) !== 'kept';
}

/**
 * Stores auto-read off, deciding inside the switch turn, and closes capture.
 *
 * The decision is the same as {@link revokeOtpAutoRead}'s for any reason the
 * caller re-reads, and the answer says whether the setting was stored off.
 *
 * @param stillDue - Re-reads, inside the turn, whether the withdrawal still applies.
 * @param close - Shuts capture down, as for {@link revokeOtpAutoRead}.
 * @returns What the withdrawal did.
 * @throws Only what `close` throws.
 */
export async function withdrawOtpAutoRead(
  stillDue: () => Promise<boolean>,
  close: () => Promise<void>,
): Promise<AutoReadWithdrawal> {
  const outcome: { value: AutoReadWithdrawal } = { value: 'kept' };
  await writeSwitch(async () => {
    const stored = await storeWithdrawal(stillDue);
    if (stored === 'kept') return;
    await close();
    outcome.value = stored;
  });
  return outcome.value;
}

/**
 * Stores auto-read off if it is on and the withdrawal still applies.
 *
 * @param stillDue - Re-reads whether the withdrawal still applies.
 * @returns `kept` when nothing is to close; otherwise whether the setting is
 *   now stored off, or the store failed and the setting may still say on.
 */
async function storeWithdrawal(stillDue: () => Promise<boolean>): Promise<AutoReadWithdrawal> {
  try {
    if ((await SecureStore.getItemAsync(AUTO_READ_KEY)) !== ENABLED) return 'kept';
    if (!(await stillDue())) return 'kept';
    await SecureStore.setItemAsync(AUTO_READ_KEY, DISABLED);
    return 'stored';
  } catch {
    return 'unsaved';
  }
}
