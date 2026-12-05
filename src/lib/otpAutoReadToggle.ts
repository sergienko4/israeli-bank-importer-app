/**
 * Decides what happens when the user moves the auto-read switch.
 *
 * Turning this on is the moment the app asks for a permission that lets it see
 * every message the phone receives, so the transition is a security control
 * rather than a preference write. One rule governs it: the stored setting may
 * never claim more than the permission actually allows.
 *
 * That means a refused request stores `false`, not `true`. A setting that reads
 * "on" while the permission is missing would tell the user codes are being
 * handled automatically while nothing is listening — they would stop watching
 * for the prompt and miss the deadline.
 *
 * The logic is separated from the switch so it can be tested without a device,
 * since neither the permission dialog nor the keystore exists under Jest.
 */

/** How the operating system answered a permission request. */
export type PermissionOutcome = 'granted' | 'denied' | 'blocked';

/** Everything the transition needs from the outside world. */
export interface AutoReadTogglePorts {
  /** Asks Android for the SMS permission, surfacing the system dialog. */
  readonly request: () => Promise<PermissionOutcome>;
  /** Writes the setting to the device's secure store. */
  readonly persist: (enabled: boolean) => Promise<void>;
}

/**
 * What the switch should show, and what the user needs to be told.
 *
 * `blocked` is separate from `denied` because it is the only one the user
 * cannot resolve from inside the app — Android stops showing the dialog, so
 * the UI has to point at system settings instead of asking again.
 */
export type AutoReadToggleResult = 'enabled' | 'disabled' | 'denied' | 'blocked' | 'failed';

/**
 * Applies the user's choice, requesting the permission when turning on.
 *
 * @param desired - True when the user is switching auto-read on.
 * @param ports - The injected permission dialog and store.
 * @returns The state the switch should settle into.
 */
export async function setAutoReadEnabled(
  desired: boolean,
  ports: AutoReadTogglePorts,
): Promise<AutoReadToggleResult> {
  try {
    if (!desired) {
      await ports.persist(false);
      return 'disabled';
    }

    const outcome = await ports.request();
    if (outcome !== 'granted') {
      // Store the refusal rather than leaving the previous value in place, so a
      // setting can never survive as "on" without the permission behind it.
      await ports.persist(false);
      return outcome;
    }

    await ports.persist(true);
    return 'enabled';
  } catch {
    // A write that failed must not be reported as success: the user would trust
    // a state the device never recorded.
    return 'failed';
  }
}

/**
 * The state the switch should settle into after a transition.
 *
 * `failed` is the one answer that carries no information about the device: the
 * write threw, so the stored value is still whatever it was. Moving the switch
 * would claim a change that never happened, and for a failed turn-off it would
 * claim reading has stopped while the receiver is still listening.
 *
 * @param result - What the transition reported.
 * @param shown - What the switch was showing before it ran.
 * @returns The state to show.
 */
export function settledSwitchState(result: AutoReadToggleResult, shown: boolean): boolean {
  if (result === 'failed') return shown;
  return result === 'enabled';
}

/** Everything reading the current state needs from the outside world. */
export interface AutoReadStatePorts {
  /** Reads the stored setting from the device's secure store. */
  readonly stored: () => Promise<boolean>;
  /** Asks Android whether the SMS permission is held, or null if it cannot say. */
  readonly granted: () => Promise<boolean | null>;
  /**
   * Hands a revoked permission to the shared repair, which re-reads the grant
   * inside the switch turn before it rewrites the setting or closes the flag.
   * Resolves true when it closed capture.
   */
  readonly revoke: () => Promise<boolean>;
  /** Pushes the stored preferences down to the native capture flag. */
  readonly applyGate: () => Promise<{ readonly pushed: boolean }>;
}

/**
 * Reads the state the switch should open in, and settles the device to match.
 *
 * Two things can drift apart while the app is not running, in both directions.
 * A permission can be taken away from system settings, leaving a setting that
 * claims more than it is allowed. And the native capture flag is derived from
 * the stored preferences, which read as false whenever the keystore is briefly
 * unreadable, so a single unlucky read can switch capture off underneath a
 * setting that still says on — silently, permanently, and invisibly to a user
 * who has been told codes are handled for them.
 *
 * So this is the one place both are put right. A revoked permission is not
 * repaired here: the answer read above can be stale by the time it lands, so a
 * user who restored the grant and switched back on would lose that enable to
 * it. Every refusal goes to the shared repair instead, which decides again
 * inside the switch turn, and when it leaves the setting alone the switch reads
 * the grant afresh. The setting is read only once the grant is confirmed.
 *
 * @param ports - The injected store, permission check, repair and gate.
 * @returns True only when the setting and the permission agree and the device
 *   was successfully settled to match; false on any failure along the way.
 */
export async function resolveAutoRead(ports: AutoReadStatePorts): Promise<boolean> {
  try {
    let granted = await ports.granted();
    // A setting that cannot be read reads as off, so a refusal goes to the
    // repair before the setting is read; the repair reads it in its own turn.
    if (granted === false) {
      if (await ports.revoke()) return false;
      // The repair found the setting off or the grant back. Showing off over a
      // setting still on would hide a receiver that is listening; one fresh
      // read settles it, and a refusal seen again is left for the next mount.
      granted = await ports.granted();
    }
    // Neither a check that could not run nor a refusal seen again says the
    // grant is there, so the flag is not opened on either.
    if (granted !== true) return false;
    if (!(await ports.stored())) return false;
    // The gate reports rather than throws, so asking it whether the write landed
    // is the only way to tell a flag the receiver will read from one that was
    // never written.
    return (await ports.applyGate()).pushed;
  } catch {
    // Nothing was reconciled, so nothing can be claimed. Showing on here would
    // be the failure this whole function exists to prevent: a switch promising
    // codes are handled while the receiver may be off. The next mount retries.
    return false;
  }
}
