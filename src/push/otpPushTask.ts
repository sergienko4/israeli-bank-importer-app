/**
 * Starts the app when the importer asks for a code and nobody is watching.
 *
 * Android delivers a push carrying a title and body straight to the tray
 * without starting a terminated app, so the ordinary "OTP required" alert
 * cannot open the auto-read window on its own. Only a headless notification —
 * data and nothing else — runs a registered task with the process dead. The
 * importer therefore has to send one alongside the visible alert for this to
 * fire; without it the task simply never runs and the user types the code, as
 * they did before.
 *
 * Registered only in a build that carries the SMS receiver: elsewhere there is
 * no window to open, so waking the process would achieve nothing.
 */
import * as Notifications from 'expo-notifications';
import * as TaskManager from 'expo-task-manager';
import { Platform } from 'react-native';

import { getPendingOtpUnattended } from '../api/importerClient';
import { refreshSettled } from '../auth/refreshLock';
import { isAutoReadBuild } from '../lib/otpAutoReadPermission';
import { syncAutoReadWindow } from '../lib/otpAutoReadWindow';
import { loadUnattendedSession } from '../lib/otpBackgroundSession';
import { RENEWAL_GRACE_MS, settleWithin, TASK_BUDGET_MS } from '../lib/otpDeadline';
import { wakeAutoReadWindow } from '../lib/otpPushWake';
import { drainHeldMessages } from '../lib/otpStashRunner';

/** Identifies the task to both `expo-task-manager` and the OS. */
export const OTP_PUSH_TASK_NAME = 'OtpPushWake';

/**
 * Brings the window up to date, then waits for any renewal it started.
 *
 * Bounded like the SMS task: an importer that stops answering must not hold the
 * task open. A push that started the app from cold has its JavaScript runtime
 * torn down shortly after this returns, taking any renewal still in flight
 * with it, so a renewal whose reply is late has to be saved first — otherwise
 * storage names a refresh token the portal has already spent.
 *
 * @returns Nothing; the outcome matters to tests, not to the OS on Android.
 */
async function handlePush(): Promise<void> {
  const deadline = Date.now() + TASK_BUDGET_MS;
  await settleWithin(
    wakeAndDrain(() => deadline - Date.now()),
    TASK_BUDGET_MS,
  );
  await settleWithin(refreshSettled(), RENEWAL_GRACE_MS);
}

/**
 * Brings the window up to date using the importer as the only authority.
 *
 * A code that arrived before the importer asked for it is already being held
 * natively, and this wake may be the first moment anything can act on it, so
 * an opened window is immediately followed by a drain.
 *
 * @param left - How long this task has before it must return.
 */
async function wakeAndDrain(left: () => number): Promise<void> {
  const outcome = await wakeAutoReadWindow({
    loadSession: () => loadUnattendedSession(left),
    getPending: getPendingOtpUnattended,
    syncWindow: (pending, connectionId) => syncAutoReadWindow(pending, Date.now(), connectionId),
    now: Date.now,
  });
  if (outcome === 'window-open') await drainHeldMessages(left);
}

/**
 * Defines and registers the background notification task.
 *
 * Called from the entry module so the task exists before anything can deliver
 * a notification to it, including a delivery that started the process.
 */
export function registerOtpPushTask(): void {
  if (Platform.OS !== 'android' || !isAutoReadBuild()) {
    return;
  }
  TaskManager.defineTask(OTP_PUSH_TASK_NAME, handlePush);
  Notifications.registerTaskAsync(OTP_PUSH_TASK_NAME).catch(() => {
    // Nothing to tell the user and nowhere to tell them: this runs before any
    // screen exists. Losing the wake costs zero-touch, not the code itself.
  });
}
