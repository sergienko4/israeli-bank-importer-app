/**
 * Marks the span in which the app replaces or removes its pairing.
 *
 * Until that change has cleaned up, the stores can still name the outgoing
 * importer, so nothing that reads them may arm capture: neither the stash flag
 * nor the auto-read window. It lives apart from both so each can check it
 * without importing the other.
 */

/** How many pairing changes are under way. */
let changes = 0;

/**
 * Tells whether a pairing change is under way.
 *
 * @returns True from the start of a change until its work settles.
 */
export function pairingChangeUnderway(): boolean {
  return changes > 0;
}

/**
 * Runs a pairing change, marked as under way until it settles.
 *
 * @param work - The pairing change.
 * @returns What the work returned.
 */
export async function duringPairingChange<T>(work: () => Promise<T>): Promise<T> {
  changes += 1;
  try {
    return await work();
  } finally {
    changes -= 1;
  }
}
