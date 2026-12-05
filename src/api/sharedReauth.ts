/**
 * One silent re-authentication per pairing at a time.
 *
 * Several requests from one pairing can be refused at once, and each would
 * otherwise renew on its own. They share one attempt instead, keyed by the
 * pairing they were asked to renew. A request from a pairing that was since
 * replaced can still be in flight, and the handler declines it; sharing that
 * answer with the current pairing's 401 would fail a request the handler could
 * have renewed, so each pairing waits only on its own attempt.
 *
 * A pairing change that failed to write keeps the address and id but installs
 * a new handler, and an attempt the replaced handler started declines. So a 401
 * joins only an attempt its own handler started, and a replaced attempt that
 * settles late leaves its successor in place.
 */
import type { Session } from './session';

/** Renews a refused session, or answers null when it cannot. */
type Renew = (refused: Session) => Promise<Session | null>;

/** A re-authentication under way, and the handler that started it. */
interface Attempt {
  handler: Renew;
  renewed: Promise<Session | null>;
}

const inFlight = new Map<string, Attempt>();

/**
 * Renews a refused session, joining the attempt its pairing already has under
 * the same handler.
 * @param key - Identifies the pairing the refused session belongs to.
 * @param handler - The re-auth handler installed now.
 * @param refused - The session the importer refused.
 * @returns A fresh session, or null when the handler declines or fails.
 */
export function sharedReauth(
  key: string,
  handler: Renew,
  refused: Session,
): Promise<Session | null> {
  const running = inFlight.get(key);
  if (running?.handler === handler) {
    return running.renewed;
  }
  const renewed: Promise<Session | null> = Promise.resolve()
    .then(() => handler(refused))
    .catch(() => null)
    .finally(() => {
      if (inFlight.get(key)?.renewed === renewed) {
        inFlight.delete(key);
      }
    });
  inFlight.set(key, { handler, renewed });
  return renewed;
}
