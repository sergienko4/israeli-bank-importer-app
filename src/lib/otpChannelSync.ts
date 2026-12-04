/**
 * Keeps the cached OTP channel, and the native capture flag that depends on it,
 * in step with the importer.
 *
 * The channel can change somewhere this app is not looking — the importer's own
 * web UI, or another phone — and the two switches that would otherwise turn
 * capture off are hidden whenever the channel is not this app. So the app
 * re-reads the channel whenever it has a session, and pushes the answer straight
 * through to the receiver.
 *
 * A failed read leaves the cache alone rather than clearing it: a flaky network
 * should not switch off a working setup. The gate is re-applied either way, so
 * the receiver always ends up holding whatever the device can actually prove.
 */
import type { Session } from '../api/importerClient';
import { getOtpSettings } from '../api/importerClient';
import type { OtpChannel } from '../api/otp';
import { currentPairing } from '../auth/pairingGeneration';
import {
  type ChannelAnswer,
  markOtpChannelStale,
  saveOtpChannel,
  StaleChannelOwnerError,
} from './otpChannelStore';
import { applyStashGate } from './otpStashGate';

/** Bumped for every channel publication, so stale reads can be discarded. */
let generation = 0;
/** True while the device cache does not hold the last confirmed channel. */
let dirty = false;
/** Bumped whenever a dirty marker is set, so an in-flight write can notice. */
let dirtyRevision = 0;
/** The last channel a particular importer confirmed, for a stale read. */
let confirmed: { baseUrl: string; channel: OtpChannel } | null = null;
/** Importers with a user save between its start and cache publication. */
const savesInFlight = new Map<string, number>();

/**
 * Reports whether an importer has a user save in flight.
 * @param baseUrl - The importer address.
 * @returns True while at least one save is between start and publication.
 */
function hasSaveInFlight(baseUrl: string): boolean {
  return (savesInFlight.get(baseUrl) ?? 0) > 0;
}

/**
 * Records a channel the importer just confirmed and re-syncs the capture flag.
 *
 * The generation is advanced before writing so a read that started earlier
 * cannot publish its older answer over this one, even when SecureStore fails.
 * @param answer - The channel the importer is currently set to, and the pairing
 *   that confirmed it; the cache is bound to that pairing so a later sign-in
 *   cannot inherit this answer.
 * @param baseUrl - The importer that confirmed it, when known.
 * @param isCurrent - Re-checks ownership inside the queued write.
 * @returns True when cached, false when the write failed, or `stale`.
 */
export async function cacheOtpChannel(
  answer: ChannelAnswer,
  baseUrl = '',
  isCurrent: () => boolean = () => true,
): Promise<boolean | 'stale'> {
  // A caller that has already lost ownership must not advance the generation:
  // doing so would discard a current publication already queued ahead of it.
  if (!isCurrent()) {
    return 'stale';
  }
  // The store refuses an answer no pairing confirmed, so it must not advance
  // the generation either. The gate is still re-applied, as for any refusal.
  if (answer.connectionId === '') {
    await applyStashGate();
    return 'stale';
  }
  generation += 1;
  const writeGeneration = generation;
  const revisionAtStart = dirtyRevision;
  const ownerAtWrite = (): boolean => isCurrent() && generation === writeGeneration;
  try {
    await saveOtpChannel(answer, ownerAtWrite, () => {
      // Record the importer's answer once its owner was checked in the queue.
      confirmed = { baseUrl, channel: answer.channel };
    });
    if (dirtyRevision === revisionAtStart) {
      dirty = false;
    }
    // Another channel means capture is off, so the close is forced: an
    // unforced one yields to any newer sync, and could be lost with it.
    await applyStashGate(answer.channel !== 'app');
    return true;
  } catch (error) {
    if (error instanceof StaleChannelOwnerError || !isCurrent()) {
      await applyStashGate();
      return 'stale';
    }
    // A write that would not take must not stop the gate below from running:
    // re-applying it is what actually closes the receiver, and it fails closed.
    // The generation moves only while this write still owns it: a newer queued
    // publication has already advanced it and must not be discarded too.
    if (generation === writeGeneration) {
      generation += 1;
    }
    dirty = true;
    dirtyRevision += 1;
    // The stored value still names the channel that was replaced. Until a
    // successful publication replaces it, no unforced gate read may trust it.
    markOtpChannelStale();
    await applyStashGate(true);
    return false;
  }
}

/**
 * Reports whether the device cache still needs a retry.
 * @returns True when the last channel write failed.
 */
export function isChannelCacheDirty(): boolean {
  return dirty;
}

/**
 * Reads the last channel this process published.
 * @param baseUrl - The importer asking for its last confirmed channel.
 * @returns The channel that importer last confirmed, or null.
 */
export function confirmedOtpChannel(baseUrl: string): OtpChannel | null {
  return confirmed?.baseUrl === baseUrl ? confirmed.channel : null;
}

/**
 * Invalidates reads that are already in flight before a channel save starts.
 * The save itself bumps the generation again when it publishes the result.
 * @param baseUrl - The importer being changed.
 */
export function beginChannelChange(baseUrl: string): void {
  savesInFlight.set(baseUrl, (savesInFlight.get(baseUrl) ?? 0) + 1);
  generation += 1;
}

/**
 * Marks a save as settled, whether or not it published.
 * @param baseUrl - The importer that was being changed.
 */
export function endChannelChange(baseUrl: string): void {
  const remaining = (savesInFlight.get(baseUrl) ?? 1) - 1;
  if (remaining > 0) {
    savesInFlight.set(baseUrl, remaining);
  } else {
    savesInFlight.delete(baseUrl);
  }
}

/** Forces the next poll to reconcile after a save that may have applied. */
export function markChannelDirty(): void {
  // A save that may have applied invalidates every read that started before
  // it, so none of them can publish the pre-save snapshot over the retry.
  generation += 1;
  dirty = true;
  dirtyRevision += 1;
}

/** What one channel refresh did. */
export type ChannelRefreshStatus = 'ok' | 'stale' | 'cache-failed' | 'failed';

/** The result of one channel refresh. */
export interface ChannelRefreshResult {
  /** Whether the read was current and what happened to the cache. */
  readonly status: ChannelRefreshStatus;
  /** The confirmed channel when the read succeeded, else null. */
  readonly channel: OtpChannel | null;
  /** Why a failed read failed, when known. */
  readonly error?: string;
}

/**
 * Re-reads the importer's OTP channel and re-syncs the native capture flag.
 *
 * A read started for one importer or before a user save is discarded before
 * it can publish, so an older answer never overwrites a newer channel.
 * @param session - The active importer session.
 * @param isCurrent - Reports whether the importer that started the read is
 *   still the active one.
 * @returns What the read did and, when successful, the confirmed channel.
 */
export async function refreshOtpChannel(
  session: Session,
  isCurrent: () => boolean = () => true,
): Promise<ChannelRefreshResult> {
  const startedAt = generation;
  const pairing = currentPairing();
  try {
    const settings = await getOtpSettings(session);
    const ownerIsCurrent = (): boolean =>
      isCurrent() && currentPairing() === pairing && !hasSaveInFlight(session.baseUrl);
    // Check before queueing: cacheOtpChannel advances the generation, and a
    // superseded read must not invalidate the user publication ahead of it.
    if (startedAt !== generation || !ownerIsCurrent()) {
      return { status: 'stale', channel: confirmedOtpChannel(session.baseUrl) };
    }
    const saved = await cacheOtpChannel(
      { channel: settings.channel, connectionId: session.connectionId ?? '' },
      session.baseUrl,
      ownerIsCurrent,
    );
    if (saved === 'stale') {
      return { status: 'stale', channel: confirmedOtpChannel(session.baseUrl) };
    }
    return {
      status: saved ? 'ok' : 'cache-failed',
      channel: settings.channel,
    };
  } catch (e) {
    // Unreachable importer: keep the last known channel and re-sync from it.
    await applyStashGate();
    return {
      status: 'failed',
      channel: null,
      error: e instanceof Error ? e.message : undefined,
    };
  }
}
