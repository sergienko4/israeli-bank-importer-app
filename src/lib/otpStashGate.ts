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
 * The hold flag deliberately does not consult the Android grant. A permission
 * check that cannot run is not evidence the user withdrew anything, so the send
 * gate refuses while this keeps holding; only an explicit revocation tears the
 * stash down.
 *
 * Turning the flag off also empties the stash, in the same native write, so
 * "not allowed to hold" and "still holding" cannot both be true.
 */
import { loadConnection } from '../auth/connectionStore';
import { loadBackgroundCaptureHoldAllowed } from './otpBackgroundGate';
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

/**
 * Syncs the flag on this device.
 *
 * Called from each switch, so the receiver's answer never lags the user's.
 *
 * @param forcedOff - When true, close the flag without reading the stores; a
 *   failed channel write must not re-arm capture from a stale cached value.
 * @returns What ended up allowed, and whether the flag was actually written.
 */
export async function applyStashGate(forcedOff = false): Promise<StashGateResult> {
  return syncStashGate({
    isAllowed: forcedOff ? () => Promise.resolve(false) : loadBackgroundCaptureHoldAllowed,
    connectionId: async () => (forcedOff ? '' : ((await loadConnection())?.connectionId ?? '')),
    setEnabled: stash.setEnabled,
  });
}

/**
 * Forgets every held message.
 *
 * Used when the device is unpaired: the messages were captured for an importer
 * this app can no longer reach, so nothing can ever spend them.
 */
export async function forgetHeldMessages(): Promise<void> {
  try {
    await stash.clear();
  } catch {
    // Nowhere to report to, and the entries expire on their own regardless.
  }
}
