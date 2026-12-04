/**
 * Remembers which OTP channel the importer is set to, so the device can answer
 * that question with no network.
 *
 * The channel itself belongs to the importer, not to this phone, but the SMS
 * receiver has to decide whether to keep a message with no session and often no
 * JavaScript alive. It cannot ask the importer, so the last answer the app was
 * given is cached here and read as part of the capture gate.
 *
 * The cached answer is bound to the pairing that confirmed it. A sign-in to
 * another importer replaces the stored connection, and this cache can only be
 * cleared after that write, so a crash, a failed delete, or a restart in between
 * leaves the old importer's channel behind. Without the binding that leftover
 * would read as permission to keep collecting bank messages for a pairing that
 * never confirmed anything.
 *
 * An absent, unreadable, or unowned entry reads as "not the app channel". A
 * device that has never been told which channel is in use has no reason to be
 * collecting bank messages, so the quiet failure is the one that stops capturing
 * rather than the one that keeps it running unseen.
 */
import * as SecureStore from 'expo-secure-store';

import type { OtpChannel } from '../api/otp';
import { loadConnection } from '../auth/connectionStore';
import { currentPairing } from '../auth/pairingGeneration';
import { writeSwitch } from './otpCaptureSwitch';

const CHANNEL_KEY = 'otp.channel.v1';

/** The only stored channel that marks this device as using the app channel. */
const APP = 'app';

/** A channel the importer reported, and the pairing that confirmed it. */
export interface ChannelAnswer {
  /** The persisted pairing id the importer answered for. */
  readonly connectionId: string;
  /** The channel the importer reported for that pairing. */
  readonly channel: OtpChannel;
}

/**
 * True once a write or delete failed, so the key may still name a pairing or a
 * channel that was replaced.
 *
 * In memory on purpose: the store is exactly what could not be written, so a
 * durable marker is not available. Until a later publication succeeds, no read
 * may answer "app" from the stale key.
 */
let stale = false;

/**
 * Reads the stale mark through a call.
 *
 * A direct read would be narrowed to `false` for the rest of a function that
 * checked it before an `await`, even though a failed delete or write can set it
 * while that read is in flight.
 * @returns True while the stored key cannot be trusted.
 */
function isStale(): boolean {
  return stale;
}

/** Marks the cached channel unusable after a write or delete of it failed. */
export function markOtpChannelStale(): void {
  stale = true;
}

/**
 * Parses a stored entry, rejecting anything that is not an owned channel.
 *
 * An entry written before the pairing binding is a bare channel name, which is
 * not JSON. It reads as unowned rather than being trusted: the app cannot say
 * which importer it belongs to, so it must not keep capture armed for it.
 * @param raw - The stored text.
 * @returns The cache entry, or null when it is absent or not one this version wrote.
 */
function parseCache(raw: string | null): ChannelAnswer | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const { connectionId, channel } = parsed as { connectionId?: unknown; channel?: unknown };
    if (typeof connectionId !== 'string' || connectionId === '') return null;
    if (typeof channel !== 'string') return null;
    return { connectionId, channel: channel as OtpChannel };
  } catch {
    return null;
  }
}

/**
 * Reads whether the current pairing was last known to collect codes here.
 *
 * The pairing is read from the same store the cache lives in, so the two cannot
 * disagree about which importer is current. Both are re-checked after the reads:
 * an answer whose reads spanned a change of the pairing number cannot stand for
 * the pairing it replaced, and a failed delete or write can mark the cache
 * unusable while this read is in flight. A read that starts after the number
 * changed but before the new pairing is stored is not caught here.
 * @returns True only when the cached channel is the app channel for the stored
 *   pairing.
 */
export async function loadOtpChannelIsApp(): Promise<boolean> {
  if (isStale()) return false;
  const pairing = currentPairing();
  try {
    const connection = await loadConnection();
    if (connection?.connectionId === undefined) return false;
    const cache = parseCache(await SecureStore.getItemAsync(CHANNEL_KEY));
    if (isStale() || currentPairing() !== pairing) return false;
    return (
      cache !== null && cache.connectionId === connection.connectionId && cache.channel === APP
    );
  } catch {
    // A locked or corrupt keystore must not leave an SMS-reading path enabled.
    return false;
  }
}

/**
 * Removes the cached channel, so a pairing change cannot leave capture armed.
 *
 * Runs in the same turn as the switch writes: a channel save that already
 * passed its owner check must not publish the old pairing's answer after this.
 * A failed delete marks the cache unusable before the turn ends, for the same
 * reason a failed save does: a send queued behind it must not read the old
 * pairing's answer.
 */
export async function clearOtpChannel(): Promise<void> {
  await writeSwitch(async () => {
    try {
      await SecureStore.deleteItemAsync(CHANNEL_KEY);
    } catch (error) {
      stale = true;
      throw error;
    }
    stale = false;
  });
}

/** Thrown when the pairing changed before a queued channel write ran. */
export class StaleChannelOwnerError extends Error {
  constructor() {
    super('The importer changed before the channel write ran.');
    this.name = 'StaleChannelOwnerError';
  }
}

/** Removes a stored value that can no longer be trusted, if the store allows it. */
async function dropUntrusted(): Promise<void> {
  try {
    await SecureStore.deleteItemAsync(CHANNEL_KEY);
  } catch {
    // The in-memory mark still closes this process; the next publication
    // replaces the value.
  }
}

/**
 * Caches the channel the importer just reported, for the pairing that asked.
 *
 * The owner check runs inside the capture-switch turn, immediately before the
 * write: an importer change while this waited must not publish its channel to
 * the replacement. `onConfirmed` runs inside that turn too, after the owner check
 * and before the write, so the in-memory answer is recorded even when the write
 * fails.
 *
 * A failed write marks the cache unusable before the turn ends. The caller marks
 * it too, but that happens after the queue releases, and a background send that
 * was waiting behind this write would otherwise read the old value and still
 * post after the mark was set.
 * @param answer - The channel the importer is currently set to, and the pairing
 *   that confirmed it; an empty pairing id is refused.
 * @param isCurrent - Reports whether the importer that confirmed it still owns
 *   the pairing.
 * @param onConfirmed - Runs after the owner check, before the write, so the
 *   in-memory answer is recorded even when SecureStore fails.
 * @throws When the secure store cannot be written, or the owner changed.
 */
export async function saveOtpChannel(
  answer: ChannelAnswer,
  isCurrent: () => boolean = () => true,
  onConfirmed: () => void = () => undefined,
): Promise<void> {
  const { connectionId, channel } = answer;
  await writeSwitch(async () => {
    if (!isCurrent() || connectionId === '') {
      throw new StaleChannelOwnerError();
    }
    onConfirmed();
    try {
      await SecureStore.setItemAsync(CHANNEL_KEY, JSON.stringify({ connectionId, channel }));
    } catch (error) {
      // The stored value still names the pairing that was replaced. Close the
      // read path before the queue releases, not after. The mark lives only in
      // memory, so also try to remove the old value: a restart would otherwise
      // read it again.
      stale = true;
      await dropUntrusted();
      throw error;
    }
    stale = false;
  });
}
