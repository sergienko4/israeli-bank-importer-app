/** An authenticated importer session (base URL + bearer token). */
export interface Session {
  baseUrl: string;
  token: string;
  /** The persisted pairing id, when the session came from stored credentials. */
  connectionId?: string;
}

/**
 * Whether a renewed session still names the same importer and pairing.
 *
 * A guard or re-auth handler can return whatever storage holds when its turn
 * comes, which may be a sign-in that landed while the request was queued. The
 * request was prepared for the original origin, so a replacement must not send
 * it there. A connection id is compared when both sides have one; a legacy
 * session without one is judged by the normalized address alone.
 *
 * @param original - The session the request was prepared for.
 * @param candidate - What the guard or re-auth returned.
 * @param normalize - Normalizes an address for comparison.
 * @returns True when the request may use the candidate.
 */
export function sameSessionOrigin(
  original: Session,
  candidate: Session,
  normalize: (url: string) => string,
): boolean {
  if (normalize(original.baseUrl) !== normalize(candidate.baseUrl)) return false;
  return (
    original.connectionId === undefined ||
    candidate.connectionId === undefined ||
    original.connectionId === candidate.connectionId
  );
}
