/**
 * Keeps the native hold flag in step with the user's switches.
 *
 * The receiver decides whether to hold a message with no JavaScript alive, so
 * it cannot consult the stored preferences. It reads a flag that lives beside
 * the held messages instead, and this is the only thing that writes it.
 *
 * The flag is paired with the connection id so every held message can name the
 * pairing it arrived under. A preference that cannot be read, a device with no
 * receiver to tell, or a pairing with no id all end with holding switched off:
 * the cost is a code the user types by hand, against the alternative of a
 * receiver quietly collecting messages that belong to nobody.
 *
 * The hold flag reads the Android grant only for an explicit refusal. A
 * permission check that cannot run is not evidence the user withdrew anything,
 * so the send gate refuses while this keeps holding; only an explicit
 * revocation closes the flag and tears the stash down.
 *
 * Turning the flag off also empties the stash, in the same native write, so
 * "not allowed to hold" and "still holding" cannot both be true.
 */
import { loadConnection } from '../auth/connectionStore';
import { isAutoReadBuild } from './otpAutoReadPermission';
import {
  type AutoReadWithdrawal,
  revokeOtpAutoRead,
  withdrawOtpAutoRead,
} from './otpAutoReadStore';
import { supersedeAutoReadWindow } from './otpAutoReadWindow';
import { checkCapturePermission, loadBackgroundCaptureHoldAllowed } from './otpBackgroundGate';
import { duringPairingChange, pairingChangeUnderway } from './otpPairingHold';
import { stash } from './otpStashSource';

/** What syncing the flag needs, injected so it can be tested without a device. */
export interface StashGatePorts {
  /** Whether both user switches are currently on. */
  readonly isAllowed: () => Promise<boolean>;
  /** The pairing the held messages would belong to. */
  readonly connectionId: () => Promise<string>;
  /** Writes the flag and pairing the receiver reads. */
  readonly setEnabled: (enabled: boolean, connectionId: string) => void;
}

/** What a sync ended up doing, so a caller can tell "off" from "never written". */
export interface StashGateResult {
  /** Whether holding ended up allowed. */
  readonly allowed: boolean;
  /**
   * Whether the flag now holds what the preferences asked for.
   *
   * False covers both a write that threw and a fail-closed fallback, because
   * neither leaves the flag standing for the switches. A caller that reports
   * the user's state needs this rather than {@link StashGateResult.allowed},
   * which is legitimately false whenever the other switch is off.
   */
  readonly pushed: boolean;
}

/**
 * Writes the user's current answer where the receiver can read it.
 *
 * @param ports - The injected preferences, pairing and native flag.
 * @returns What ended up allowed, and whether the flag was actually written.
 */
export async function syncStashGate(ports: StashGatePorts): Promise<StashGateResult> {
  try {
    const [allowed, connectionId] = await Promise.all([ports.isAllowed(), ports.connectionId()]);
    // A pair with no id cannot own what is held, so it is not allowed to hold.
    const enabled = allowed && connectionId !== '';
    ports.setEnabled(enabled, enabled ? connectionId : '');
    return { allowed: enabled, pushed: true };
  } catch {
    try {
      ports.setEnabled(false, '');
    } catch {
      // No receiver to tell, so there is nothing holding anything either.
    }
    return { allowed: false, pushed: false };
  }
}

/** Counts gate syncs, so an older one can tell a newer one has started. */
let syncs = 0;

/** The sync that overtook an older one, whose result the older one reports. */
interface Overtaken {
  /** What the newer sync reports. */
  readonly next: Promise<StashGateResult>;
}

/** Hands the newest sync the one that overtook it; replaced by each new sync. */
let announce: (next: Promise<StashGateResult>) => void = () => {
  // Nothing is waiting before the first sync.
};

/**
 * Returns the signal that tells the sync starting now which sync overtook it.
 *
 * @returns A promise that settles as soon as the next sync starts.
 */
function overtaken(): Promise<Overtaken> {
  return new Promise<Overtaken>((resolve) => {
    announce = (next) => {
      resolve({ next });
    };
  });
}

/**
 * Syncs the flag on this device.
 *
 * Called from each switch, so the receiver's answer never lags the user's.
 *
 * Reading the stores takes a while, and a caller that knows capture is off can
 * force the flag off meanwhile. A read that started
 * before a newer sync therefore writes nothing: its answer could re-open the
 * flag after the newer sync closed it. It reports the result of the sync that
 * overtook it as soon as that one starts, without waiting for its own read; a
 * caller is never held up by a read that no longer decides anything, and a
 * close settles every sync before it. A forced close is always written, since
 * off is never the unsafe answer, and so is every sync that starts while a
 * pairing change holds the gate closed. Every write of off also stops any window
 * sync still reading the switches from opening the auto-read window it shuts.
 *
 * @param forcedOff - When true, close the flag without reading the stores, for
 *   a caller that knows capture is off: what the stores hold may be stale,
 *   and an opt-out must empty the stash even if the user switches back on.
 * @returns What ended up allowed, and whether the flag was actually written.
 */
export function applyStashGate(forcedOff = false): Promise<StashGateResult> {
  syncs += 1;
  const mine = syncs;
  const closing = forcedOff || pairingChangeUnderway();
  // Writing the flag off shuts the native window too, so a poll still reading
  // the switches must not open it again. A forced close is known off now.
  if (closing) supersedeAutoReadWindow();
  const predecessor = announce;
  const successor = overtaken();
  const own = syncStashGate({
    isAllowed: closing ? () => Promise.resolve(false) : loadBackgroundCaptureHoldAllowed,
    connectionId: closing ? () => Promise.resolve('') : storedConnectionId,
    setEnabled: (enabled, connectionId) => {
      if (!closing && syncs !== mine) return;
      if (!enabled) supersedeAutoReadWindow();
      stash.setEnabled(enabled, connectionId);
    },
  });
  // A successor starts before this read can find it has been overtaken, so it
  // wins the race whenever this sync wrote nothing. Each overtaken sync then
  // follows the one right after it, so a chain stops at the first close and
  // never waits on a stalled read once a newer sync has started.
  const run = closing
    ? own
    : Promise.race([own, successor]).then((result) => ('next' in result ? result.next : result));
  predecessor(run);
  return run;
}

/**
 * Reads the id of the stored pairing, the one held messages would belong to.
 *
 * @returns The id, or empty when unpaired or when the pairing predates ids.
 */
async function storedConnectionId(): Promise<string> {
  return (await loadConnection())?.connectionId ?? '';
}

/**
 * Keeps every gate sync closed, and the auto-read window shut, while a pairing
 * is replaced or removed.
 *
 * A sync that starts in that window would read the outgoing pairing's channel
 * and could re-open the flag after the change closed it. A process that died
 * before the change's own clean-up would then leave the receiver holding
 * messages beside a pairing that never allowed it. A window poll would let
 * messages reach JavaScript for it the same way.
 *
 * @param work - The pairing change, which closes the gate itself first.
 * @returns What the work returned.
 */
export function keepStashGateClosed<T>(work: () => Promise<T>): Promise<T> {
  return duringPairingChange(work);
}

/**
 * Forgets every held message.
 *
 * Used when the device is unpaired: the messages were captured for an importer
 * this app can no longer reach, so nothing can ever spend them. Also used when
 * a pairing stored before connection ids existed is given one, since nothing
 * can attribute the messages held before it to the new id.
 *
 * @returns Whether the stash confirmed it is empty on disk, where a restart
 *   cannot bring the messages back. A pairing change has nowhere to report a
 *   failure to, and the entries expire on their own; a caller about to
 *   attribute what is held to a pairing must not go on without it.
 */
export async function forgetHeldMessages(): Promise<boolean> {
  try {
    await stash.clear();
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether a fresh read still finds the SMS grant withdrawn.
 *
 * @returns False for a grant the user restored and for one that cannot be read.
 */
async function grantStillRevoked(): Promise<boolean> {
  return (await checkCapturePermission()) === 'revoked';
}

/**
 * Drops the held messages and forces the flag off.
 *
 * The flag write also shuts the auto-read window and empties the stash. The
 * close goes through {@link applyStashGate} rather than straight to the flag,
 * so a sync that read the switches before the revocation cannot re-open it
 * afterwards. Neither step takes the capture-switch turn, and neither rejects.
 *
 * @returns Once the flag has been written.
 */
async function closeCapture(): Promise<void> {
  await forgetHeldMessages();
  await applyStashGate(true);
}

/**
 * Repairs the device after Android took the SMS grant away, if it needs it.
 *
 * The setting is stored off first, so the next launch and the settings card
 * agree with the grant even if a later step fails. That store decides inside
 * the switch turn and does nothing when auto-read is already off or the grant
 * is back, and then nothing else here runs either. Capture is closed in that
 * same turn, also when the store fails and the setting may still say on, so
 * an enable the user queues behind the repair syncs after the close rather
 * than being overtaken by it.
 *
 * @returns True when it forced the flag off.
 */
async function repairRevokedGrant(): Promise<boolean> {
  if (!isAutoReadBuild()) return false;
  return revokeOtpAutoRead(grantStillRevoked, closeCapture);
}

/**
 * Repairs the device after Android took the SMS grant away.
 *
 * Runs outside the capture-switch turn: the store it makes takes that turn,
 * and nesting it would deadlock.
 *
 * @returns True when it closed capture; false when the setting was already off,
 *   the grant is back or cannot be read, or this build has no receiver.
 */
export function revokeCapture(): Promise<boolean> {
  return repairRevokedGrant();
}

/**
 * Stores auto-read off because the receiver could not take the hold it asks for.
 *
 * Left on, the window reader and the capture mode would keep reading codes
 * behind a switch that shows off. Like the grant repair, it decides inside the
 * switch turn: a setting already off is not rewritten, and a tap that began
 * after the caller read the setting keeps its own answer.
 *
 * Runs outside the capture-switch turn, for the same reason as the repair.
 *
 * @param untouched - Whether no tap has changed the switch since it was read.
 * @returns Whether it stored the setting off, closed capture without managing
 *   to, or left both alone.
 */
export function withdrawUnheldAutoRead(untouched: () => boolean): Promise<AutoReadWithdrawal> {
  return withdrawOtpAutoRead(() => Promise.resolve(untouched()), closeCapture);
}

/**
 * Brings the device in line with the SMS grant and the switches at startup.
 *
 * A revocation is repaired first. Otherwise the flag is synced from the
 * switches; after a repair it is not, because that sync would re-read what the
 * repair just decided and, on a read that failed, could re-open the flag.
 *
 * An unknown grant is deliberately not repaired: a check that could not run is
 * not evidence the user withdrew anything, and the hold flag must survive it.
 *
 * A gate sync that starts while startup is reading the grant read the switches
 * later, so startup leaves the flag to it. A repair running beside startup can
 * close the flag without managing to store the setting off, and a sync from
 * those unchanged switches would re-open what it closed.
 *
 * @returns Nothing; the next send or launch looks again.
 */
export async function reconcileCapturePermission(): Promise<void> {
  const seen = syncs;
  if ((await checkCapturePermission()) === 'revoked' && (await repairRevokedGrant())) return;
  if (syncs !== seen) return;
  await applyStashGate();
}
