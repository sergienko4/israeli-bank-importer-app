/**
 * Decides whether the background capture path may run at all.
 *
 * The Android grant is answered once and then stays granted, but the user can
 * still take it away in Android Settings. The two switches the user can move in
 * this app, the channel, and the grant itself are therefore all consulted
 * before a message is examined or a code is sent.
 *
 * Both switches are required, not either. Auto-read with auto-submit off means
 * the user wants to confirm each code, and the background path has no way to
 * offer that: when the process was started by an arriving message there is no
 * screen to fill in, and holding the code until one appears would store a
 * one-time code the app promises never to keep. The foreground consent prompt
 * already serves that combination, so the background window simply stays shut.
 *
 * The channel is the third condition, and it is not a switch the user moves
 * here. When the importer collects codes over Telegram it never asks this app
 * for one, so a message read on this device could never be spent — and the two
 * switches are hidden on that channel, which would otherwise leave a receiver
 * collecting bank messages with nothing on screen to turn it off.
 *
 * The grant is the fourth. It is the one condition that can make every other
 * answer a lie, so only its explicit answer reaches the hold flag:
 *
 * - `revoked` means Android says the app may not receive SMS. The stored
 *   auto-read setting is repaired to off, the native hold flag is closed, and
 *   the held messages are dropped. Nothing can spend them any more. The hold
 *   flag reads the grant itself, so it stays closed even when that repair
 *   could not be saved.
 * - `unknown` means the grant could not be determined, or another condition
 *   simply does not allow a send. The send is refused, but the hold flag and
 *   the held messages are left exactly as they were: a failed check is not
 *   evidence the user withdrew anything.
 */
import { submitOtpUnattended } from '../api/importerClient';
import type { SaveResult } from '../api/manifest';
import { withOtpLane } from '../api/writeQueue';
import { currentPairing } from '../auth/pairingGeneration';
import { checkReceiveSms, isAutoReadBuild } from './otpAutoReadPermission';
import { loadOtpAutoRead } from './otpAutoReadStore';
import { loadOtpAutoSubmit } from './otpAutoSubmitStore';
import { type CodeSend, SendClaimedError } from './otpBackgroundSubmit';
import { SendRefusedError, startIfAllowed } from './otpCaptureSwitch';
import { loadOtpChannelIsApp } from './otpChannelStore';

/**
 * What the grant and the switches together say about a background send.
 *
 * `revoked` is the only state that changes anything on disk; `unknown` is the
 * fail-closed answer that leaves the hold flag alone.
 */
export type CaptureState = 'allowed' | 'revoked' | 'unknown';

/**
 * Whether the user's switches and the active channel permit capture.
 *
 * A pure decision over the three stored answers. The Android grant is read
 * separately by the hold and send gates below, because they must treat a
 * grant that could not be read differently.
 *
 * @param autoRead - Whether the user allows codes to be read from messages.
 * @param autoSubmit - Whether the user allows a code to be sent unconfirmed.
 * @param channelIsApp - Whether the importer collects codes in this app.
 * @returns True only when all three are on.
 */
export function backgroundCaptureAllowed(
  autoRead: boolean,
  autoSubmit: boolean,
  channelIsApp: boolean,
): boolean {
  return autoRead && autoSubmit && channelIsApp;
}

/** What the Android grant alone says. */
export type PermissionState = 'granted' | 'revoked' | 'unknown';

/**
 * Reads the Android grant, keeping "could not tell" apart from "refused".
 *
 * @returns `revoked` only when Android explicitly says no.
 */
export async function checkCapturePermission(): Promise<PermissionState> {
  // A build without the receiver never declared RECEIVE_SMS; asking would
  // report a revocation on every launch and rewrite settings that do not apply.
  if (!isAutoReadBuild()) return 'unknown';
  try {
    const granted = await checkReceiveSms();
    if (granted === true) return 'granted';
    return granted === false ? 'revoked' : 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Reads the stored switches and channel alone.
 *
 * @returns True only when both switches are on and the channel is this app.
 */
async function switchesAllow(): Promise<boolean> {
  const [autoRead, autoSubmit, channelIsApp] = await Promise.all([
    loadOtpAutoRead(),
    loadOtpAutoSubmit(),
    loadOtpChannelIsApp(),
  ]);
  return backgroundCaptureAllowed(autoRead, autoSubmit, channelIsApp);
}

/**
 * Decides whether the native side may hold messages and open its window.
 *
 * Used by the native hold flag and the auto-read window. Only an explicit
 * refusal from Android closes them here: a grant that could not be read is not
 * evidence the user withdrew anything, so it leaves them as the switches say.
 * A refusal closes them even while the switches still read on, because the
 * stored setting can outlive the grant it was given under.
 *
 * @returns True only when both switches are on, the channel is this app, and
 *   Android has not refused the grant.
 */
export async function loadBackgroundCaptureHoldAllowed(): Promise<boolean> {
  const [switches, permission] = await Promise.all([switchesAllow(), checkCapturePermission()]);
  return switches && permission !== 'revoked';
}

/**
 * Reads the switches, channel and Android grant for a background send.
 *
 * @returns `allowed` only when every condition is on; `revoked` when Android
 *   explicitly refuses SMS; `unknown` for a grant that could not be read or any
 *   other condition that simply does not allow a send.
 */
export async function loadBackgroundCaptureAllowed(): Promise<CaptureState> {
  try {
    const [hold, permission] = await Promise.all([switchesAllow(), checkCapturePermission()]);
    if (permission === 'revoked') return 'revoked';
    return permission === 'granted' && hold ? 'allowed' : 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Whether a background send may start, as a plain boolean.
 *
 * Used where the caller only needs the answer (a token renewal or a drain gate)
 * and has no repair to do: a revoked grant is left for the send path or startup
 * to repair, and an unknown one simply refuses.
 *
 * @returns True only for the full `allowed` state.
 */
export async function captureSendAllowed(): Promise<boolean> {
  return (await loadBackgroundCaptureAllowed()) === 'allowed';
}

/**
 * Sends a captured code from background work, if the switches still allow it.
 *
 * Every background path reads the switches when it wakes, but then fetches a
 * session and the request it answers before it sends anything, and the user
 * can turn capture off in between. So the switches are read again here, in
 * turn with any change to them, straight before the code leaves the device.
 *
 * The user can also sign in to another importer or disconnect in that gap. The
 * session would then still name the importer the user moved away from, so the
 * send also checks that the pairing it was loaded for is still the one in
 * force, at the moment the send starts.
 *
 * The caller can stop waiting while the send waits its turn, so the send claims
 * its start from the caller last, in the same step. A caller that has already
 * given up then gets no request that it would have to answer for.
 *
 * The send joins the same per-request lane as the foreground prompt, so the
 * two cannot start a POST for one request at the same time. The switch, pairing
 * and claim checks run when the lane reaches this send, not when it was queued:
 * a foreground submission can hold the lane long enough for the user to change
 * a switch or sign in elsewhere.
 *
 * The persisted claim is taken in the same turn, through `reserve`, only once
 * the switches, the pairing and the request window have all allowed the send.
 * A send that waits behind a switch write, or that any of them refuses,
 * therefore holds no claim, and a task cut off while it waits leaves none
 * behind. The claim is local storage, so a switch write waits only for that
 * write; the request itself still runs outside the turn. A request that
 * already had its automatic send, or a code that may already have been judged,
 * refuses the send without touching the claim: it belongs to a send that
 * already started. A reserve that fails is read the same way, since it proves
 * nothing about the code. A refusal after the claim was taken — the pairing,
 * the window, or the caller's own claim on its start, all read again in the
 * step that sends — releases it through `releaseClaim`, even when the caller
 * has already stopped waiting.
 *
 * The grant is read in the same step, and anything short of granted refuses
 * without touching the hold flag or the held messages. Repairing a revocation
 * is the caller's job, done when it woke: the repair saves a switch, which
 * would wait on the very turn this check runs in. A switch read that fails
 * counts as off: letting its error through would read as a send whose fate is
 * unknown, and spend a code that never left the device.
 *
 * @param send - The code, the request it answers, the session it goes over,
 *   the caller's claim on its start, and the persisted claim to take or release.
 * @returns What the importer said.
 * @throws SendRefusedError when the send was refused before it started, so
 *   the caller can tell a code that never left the device from one whose fate
 *   is unknown; {@link SendClaimedError} when the request was already claimed
 *   or the code may already have been judged; or whatever the send threw.
 */
export function submitWhileAllowed(send: CodeSend): Promise<SaveResult> {
  const { session, requestId, code, claim, stillOpen, reserve, releaseClaim } = send;
  // Neither has side effects, so both can be read before the claim is taken
  // and again in the step that sends. The caller's claim is read only there.
  const current = (): boolean => currentPairing() === session.pairing && stillOpen();
  // Take the same lane the foreground prompt uses before reading the switches:
  // a send that waited behind another one must not act on the permission and
  // pairing it observed before the wait.
  return withOtpLane(requestId, async () => {
    const ledger: { state: 'untaken' | 'taken' | 'refused' } = { state: 'untaken' };
    const started = await startIfAllowed(
      async () => {
        if ((await loadBackgroundCaptureAllowed()) !== 'allowed' || !current()) return false;
        ledger.state = (await reserve().catch(() => false)) ? 'taken' : 'refused';
        return ledger.state === 'taken';
      },
      () => submitOtpUnattended(session, requestId, code),
      () => current() && claim(),
    );
    if (started !== null) return started.result;
    if (ledger.state === 'refused') throw new SendClaimedError();
    if (ledger.state === 'taken') await releaseClaim();
    throw new SendRefusedError();
  });
}
