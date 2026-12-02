/**
 * Turns a bank id from the importer into a name a person can read.
 *
 * The app has no manifest on the OTP path, so the id is all it can use:
 * `hapoalim` becomes Hapoalim, `otsarHahayal` becomes Otsar Hahayal, and
 * `visaCal` becomes Visa Cal. Brand casing the split cannot infer (`onezero`)
 * is listed explicitly.
 */

/** Ids whose brand casing camel-case splitting cannot recover. */
const KNOWN_NAMES = new Map<string, string>([
  ['onezero', 'OneZero'],
  ['visacal', 'Visa Cal'],
]);

/**
 * Formats a bank id as a display name.
 * @param id - The bank id the importer recorded.
 * @returns A capitalised name, or "this bank" when nothing readable is left.
 */
export function bankDisplayName(id: string): string {
  const trimmed = id.trim();
  const known = KNOWN_NAMES.get(trimmed.toLowerCase());
  if (known !== undefined) {
    return known;
  }
  const spaced = trimmed
    .replace(/([a-z0-9])([A-Z])/gu, '$1 $2')
    .replace(/[_-]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (spaced === '') {
    return 'this bank';
  }
  return spaced
    .split(' ')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}
