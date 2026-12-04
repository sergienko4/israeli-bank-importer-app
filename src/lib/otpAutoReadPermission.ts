/**
 * Binds the auto-read decision to the two platform surfaces it needs: the
 * build flag baked into the app config, and Android's runtime permission
 * dialog.
 *
 * The mapping from Android's answer to our own vocabulary is separated out and
 * tested, because the distinction it draws is the one the UI depends on:
 * `never_ask_again` is not just another refusal, it means the dialog will not
 * appear again and the user has to be sent to system settings instead.
 */
import Constants from 'expo-constants';
import { PermissionsAndroid, Platform } from 'react-native';

import type { PermissionOutcome } from './otpAutoReadToggle';

/**
 * Translates Android's permission result into the outcomes this app acts on.
 *
 * @param status - The raw result from `PermissionsAndroid.request`.
 * @returns The outcome the toggle logic understands.
 */
export function toPermissionOutcome(status: string): PermissionOutcome {
  if (status === PermissionsAndroid.RESULTS.GRANTED) return 'granted';
  // Anything Android will not re-prompt for is `blocked`, because asking again
  // is a no-op and the user would see a switch that never moves.
  if (status === PermissionsAndroid.RESULTS.NEVER_ASK_AGAIN) return 'blocked';
  return 'denied';
}

/**
 * Whether this build was produced with SMS auto-read compiled in.
 *
 * Reads the flag the app config wrote at build time. A released build has no SMS
 * permission in its manifest at all, so the feature must stay hidden there
 * rather than offering a switch that could never work. The same holds on any
 * platform other than Android, which has no SMS receiver whatever the flag says.
 * @returns True only on Android, when the build opted in with `OTP_SMS_AUTOREAD=1`.
 */
export function isAutoReadBuild(): boolean {
  return Platform.OS === 'android' && Constants.expoConfig?.extra?.otpSmsAutoRead === true;
}

/**
 * Whether Android has granted permission to receive SMS, or cannot say.
 *
 * The distinction matters to anything that would *act* on a missing grant: a
 * check that could not run is not evidence the user withdrew anything, and
 * treating it as one throws away an opt-in and every message being held.
 *
 * @returns True or false when Android answered, null when it would not.
 */
export async function checkReceiveSms(): Promise<boolean | null> {
  if (Platform.OS !== 'android') return false;
  try {
    return await PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.RECEIVE_SMS);
  } catch {
    // No answer is its own state here, distinct from a refusal.
    return null;
  }
}

/**
 * Whether Android has already granted permission to receive SMS.
 *
 * Asks without showing anything, so it is safe to call while deciding how to
 * capture a code. Answers false off Android and on any failure, which lands
 * the caller on the flow that asks the user rather than on a silent one.
 *
 * @returns True only when the grant is currently in force.
 */
export async function hasReceiveSms(): Promise<boolean> {
  return (await checkReceiveSms()) === true;
}

/**
 * Asks Android for permission to receive SMS, showing the system dialog.
 *
 * @returns The user's answer, or `denied` on any platform without the dialog.
 */
export async function requestReceiveSms(): Promise<PermissionOutcome> {
  if (Platform.OS !== 'android') return 'denied';
  const status = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.RECEIVE_SMS, {
    title: 'Read bank codes from messages',
    message:
      'This lets the app fill in a bank one-time code by itself. It never reads your existing messages. A code that arrives before the importer asks for it is kept for ten minutes, then dropped.',
    buttonPositive: 'Allow',
    buttonNegative: 'Not now',
  });
  return toPermissionOutcome(status);
}
